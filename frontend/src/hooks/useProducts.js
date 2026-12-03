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
        availableForSale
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
    if (inStockOnly || available) parts.push("available_for_sale:true");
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
        inStock: product.availableForSale ?? variant?.availableForSale ?? false,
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
    // phase: "all" = utan uppdelning, "in" = i lager (cursor i after),
    // "out" = slutsålda (redan hämtade, väntar i queue)
    const [cursor, setCursor] = useState({ phase: "all", after: null, queue: [], hasNextPage: false });

    // Räknas upp vid varje ny filtrering, så att svar från en gammal
    // filtrering (t.ex. en "ladda fler" som fortfarande pågår) ignoreras.
    const requestId = useRef(0);

    // Uppdelning behövs inte när bara produkter i lager visas
    const splitByStock = Boolean(outOfStockLast) && !inStockOnly;

    const fetchPage = useCallback((phase, after, limit) => fetchProductsPage({
        limit,
        after,
        query: buildQuery({
            search, productType, tag, inStockOnly, minPrice, maxPrice,
            available: phase === "in",
        }),
        sortKey: sortKey ?? (search?.trim() ? "RELEVANCE" : "BEST_SELLING"),
        reverse: reverse ?? false,
    }), [search, productType, tag, inStockOnly, minPrice, maxPrice, sortKey, reverse]);

    // Filtret available_for_sale:false fungerar inte pålitligt. Därför hämtas alla
    // produkter (250 åt gången, i vald sortering) och de som går att köpa
    // sorteras bort här.
    const fetchAllOutOfStock = useCallback(async () => {
        const result = [];
        let after = null;
        do {
            const page = await fetchPage("all", after, 250);
            result.push(...page.products.filter((p) => !p.inStock));
            after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
        } while (after);
        return result;
    }, [fetchPage]);

    // Hämtar nästa sida från given position. När produkterna i lager tar
    // slut fylls sidan på med slutsålda, så att varje sida blir full.
    const fetchNext = useCallback(async (pos) => {
        if (pos.phase === "out") {
            const rest = pos.queue.slice(pageSize);
            return {
                products: pos.queue.slice(0, pageSize),
                next: { phase: "out", after: null, queue: rest, hasNextPage: rest.length > 0 },
            };
        }

        const page = await fetchPage(pos.phase, pos.after, pageSize);

        if (pos.phase === "in" && !page.pageInfo.hasNextPage) {
            const queue = await fetchAllOutOfStock();
            const remaining = pageSize - page.products.length;
            const rest = queue.slice(remaining);
            return {
                products: [...page.products, ...queue.slice(0, remaining)],
                next: { phase: "out", after: null, queue: rest, hasNextPage: rest.length > 0 },
            };
        }

        return {
            products: page.products,
            next: {
                phase: pos.phase,
                after: page.pageInfo.endCursor,
                queue: [],
                hasNextPage: page.pageInfo.hasNextPage,
            },
        };
    }, [fetchPage, fetchAllOutOfStock, pageSize]);

    // Första sidan – körs vid start och när filter ändras
    useEffect(() => {
        const id = ++requestId.current;

        async function load() {
            setLoading(true);
            setLoadingMore(false);
            setError(null);

            try {
                const page = await fetchNext({ phase: splitByStock ? "in" : "all", after: null, queue: [] });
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
            // Skydd mot dubbletter om samma produkt skulle komma tillbaka
            setProducts((prev) => {
                const seen = new Set(prev.map((p) => p.id));
                return [...prev, ...page.products.filter((p) => !seen.has(p.id))];
            });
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
