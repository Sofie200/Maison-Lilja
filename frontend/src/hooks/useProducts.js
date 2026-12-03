import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "../shopify/client";

const EXCLUDED_TAGS = ["Kurs", "Chokladprovning"];

const PRODUCTS_QUERY = `
  query ProductsQuery($limit: Int!, $after: String, $query: String, $sortKey: ProductSortKeys, $reverse: Boolean)
  @inContext(language: SV) {
    products(first: $limit, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        images(first: 1) { nodes { url altText } }
        variants(first: 1) {
          nodes {
            price { amount }
            compareAtPrice { amount }
            availableForSale
            quantityAvailable
            currentlyNotInStock
          }
        }
      }
    }
  }
`;

function buildQuery({ search, productType, tag, inStockOnly, minPrice, maxPrice, available } = {}) {
    const parts = EXCLUDED_TAGS.map((t) => `tag_not:"${t}"`);

    // Söktermen först. Tecken som har betydelse i Shopifys söksyntax tas bort.
    const term = search?.trim().replace(/["\\:()]/g, " ");
    if (term) parts.unshift(term);

    if (productType) parts.push(`product_type:"${productType}"`);
    if (tag) parts.push(`tag:"${tag}"`);
    if (inStockOnly || available === true) parts.push("available_for_sale:true");
    else if (available === false) parts.push("available_for_sale:false");
    if (minPrice != null) parts.push(`variants.price:>=${minPrice}`);
    if (maxPrice != null) parts.push(`variants.price:<=${maxPrice}`);

    return parts.join(" AND ");
}

function mapProduct(product) {
    const variant = product.variants?.nodes?.[0];
    const price = variant?.price?.amount ? Number(variant.price.amount) : null;
    const compareAtPrice = variant?.compareAtPrice?.amount
        ? Number(variant.compareAtPrice.amount)
        : null;

    return {
        ...product,
        inStock: variant?.availableForSale ?? false,
        quantityAvailable: variant?.quantityAvailable ?? null,
        price,
        compareAtPrice,
        onSale: compareAtPrice !== null && price !== null && compareAtPrice > price,
    };
}

async function fetchProductsPage(variables) {
    const response = await fetch(client.getStorefrontApiUrl(), {
        method: "POST",
        headers: client.getPublicTokenHeaders(),
        body: JSON.stringify({ query: PRODUCTS_QUERY, variables }),
    });

    const data = await response.json();

    if (data.errors) {
        console.error("❌ GraphQL errors:", data.errors);
        throw new Error("Produkter kunde inte hämtas.");
    }

    if (!data.data?.products) {
        throw new Error("Produkter kunde inte hämtas.");
    }

    return {
        products: data.data.products.nodes.map(mapProduct),
        pageInfo: data.data.products.pageInfo,
    };
}

/**
 * Hämtar produkter sidvis (pageSize åt gången).
 * loadMore() hämtar nästa sida och lägger till den i listan.
 * När filter/sortering ändras börjar listan om från första sidan.
 *
 * Med outOfStockLast hämtas först alla produkter i lager och sedan de
 * slutsålda, så att slutsålda alltid hamnar sist även med "ladda fler".
 * Vald sortering gäller inom varje grupp.
 */
export function useProducts(pageSize = 12, filters = {}) {
    const {
        search, productType, tag, inStockOnly, minPrice, maxPrice, sortKey, reverse, outOfStockLast,
    } = filters;
    const [products, setProducts] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState(null);

    // Var nästa sida ska hämtas ifrån.
    // phase: "all" = utan uppdelning, "in" = i lager, "out" = slutsålda
    const [cursor, setCursor] = useState({ phase: "all", after: null, hasNextPage: false });

    // Räknas upp vid varje ny filtrering, så att svar från en gammal
    // filtrering (t.ex. en "ladda fler" som fortfarande pågår) ignoreras.
    const requestId = useRef(0);

    // Uppdelning behövs inte när bara produkter i lager visas
    const splitByStock = Boolean(outOfStockLast) && !inStockOnly;

    const fetchPage = useCallback((phase, after, limit) => {
        const available = phase === "in" ? true : phase === "out" ? false : undefined;
        return fetchProductsPage({
            limit,
            after,
            query: buildQuery({ search, productType, tag, inStockOnly, minPrice, maxPrice, available }),
            sortKey: sortKey ?? (search?.trim() ? "RELEVANCE" : "BEST_SELLING"),
            reverse: reverse ?? false,
        });
    }, [search, productType, tag, inStockOnly, minPrice, maxPrice, sortKey, reverse]);

    // Hämtar nästa sida från given position. När produkterna i lager tar
    // slut fylls sidan på med slutsålda, så att varje sida blir full.
    const fetchNext = useCallback(async ({ phase, after }) => {
        const page = await fetchPage(phase, after, pageSize);
        let result = page.products;
        let next = { phase, after: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };

        if (phase === "in" && !page.pageInfo.hasNextPage) {
            const remaining = pageSize - result.length;
            // Är sidan redan full hämtas en slutsåld produkt bara för att
            // se om knappen "Ladda fler" ska visas.
            const out = await fetchPage("out", null, Math.max(remaining, 1));

            if (remaining > 0) {
                result = [...result, ...out.products];
                next = { phase: "out", after: out.pageInfo.endCursor, hasNextPage: out.pageInfo.hasNextPage };
            } else {
                next = { phase: "out", after: null, hasNextPage: out.products.length > 0 };
            }
        }

        return { products: result, next };
    }, [fetchPage, pageSize]);

    // Första sidan – körs vid start och när filter ändras
    useEffect(() => {
        const id = ++requestId.current;

        async function load() {
            setLoading(true);
            setLoadingMore(false);
            setError(null);

            try {
                const page = await fetchNext({ phase: splitByStock ? "in" : "all", after: null });
                if (id !== requestId.current) return;
                setProducts(page.products);
                setCursor(page.next);
            } catch (err) {
                console.error("❌ useProducts crashed:", err);
                if (id === requestId.current) setError(err.message || "Ett oväntat fel inträffade.");
            } finally {
                if (id === requestId.current) setLoading(false);
            }
        }

        load();
    }, [fetchNext, splitByStock]);

    // Nästa sida
    const loadMore = useCallback(async () => {
        if (loading || loadingMore || !cursor.hasNextPage) return;

        const id = requestId.current;
        setLoadingMore(true);

        try {
            const page = await fetchNext(cursor);
            if (id !== requestId.current) return;
            setProducts((prev) => [...prev, ...page.products]);
            setCursor(page.next);
        } catch (err) {
            console.error("❌ useProducts loadMore crashed:", err);
            if (id === requestId.current) setError(err.message || "Ett oväntat fel inträffade.");
        } finally {
            if (id === requestId.current) setLoadingMore(false);
        }
    }, [loading, loadingMore, cursor, fetchNext]);

    return {
        products,
        loading,
        loadingMore,
        error,
        hasNextPage: cursor.hasNextPage,
        loadMore,
    };
}
