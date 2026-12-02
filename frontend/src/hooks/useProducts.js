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

function buildQuery({ search, productType, tag, inStockOnly, minPrice, maxPrice } = {}) {
    const parts = EXCLUDED_TAGS.map((t) => `tag_not:"${t}"`);

    // Söktermen först. Tecken som har betydelse i Shopifys söksyntax tas bort.
    const term = search?.trim().replace(/["\\:()]/g, " ");
    if (term) parts.unshift(term);

    if (productType) parts.push(`product_type:"${productType}"`);
    if (tag) parts.push(`tag:"${tag}"`);
    if (inStockOnly) parts.push("available_for_sale:true");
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
 */
export function useProducts(pageSize = 12, filters = {}) {
    const { search, productType, tag, inStockOnly, minPrice, maxPrice, sortKey, reverse } = filters;
    const [products, setProducts] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState(null);
    const [pageInfo, setPageInfo] = useState({ hasNextPage: false, endCursor: null });

    // Räknas upp vid varje ny filtrering, så att svar från en gammal
    // filtrering (t.ex. en "ladda fler" som fortfarande pågår) ignoreras.
    const requestId = useRef(0);

    const buildVariables = useCallback((after) => ({
        limit: pageSize,
        after,
        query: buildQuery({ search, productType, tag, inStockOnly, minPrice, maxPrice }),
        sortKey: sortKey ?? (search?.trim() ? "RELEVANCE" : "BEST_SELLING"),
        reverse: reverse ?? false,
    }), [pageSize, search, productType, tag, inStockOnly, minPrice, maxPrice, sortKey, reverse]);

    // Första sidan – körs vid start och när filter ändras
    useEffect(() => {
        const id = ++requestId.current;

        async function load() {
            setLoading(true);
            setLoadingMore(false);
            setError(null);

            try {
                const page = await fetchProductsPage(buildVariables(null));
                if (id !== requestId.current) return;
                setProducts(page.products);
                setPageInfo(page.pageInfo);
            } catch (err) {
                console.error("❌ useProducts crashed:", err);
                if (id === requestId.current) setError(err.message || "Ett oväntat fel inträffade.");
            } finally {
                if (id === requestId.current) setLoading(false);
            }
        }

        load();
    }, [buildVariables]);

    // Nästa sida
    const loadMore = useCallback(async () => {
        if (loading || loadingMore || !pageInfo.hasNextPage) return;

        const id = requestId.current;
        setLoadingMore(true);

        try {
            const page = await fetchProductsPage(buildVariables(pageInfo.endCursor));
            if (id !== requestId.current) return;
            setProducts((prev) => [...prev, ...page.products]);
            setPageInfo(page.pageInfo);
        } catch (err) {
            console.error("❌ useProducts loadMore crashed:", err);
            if (id === requestId.current) setError(err.message || "Ett oväntat fel inträffade.");
        } finally {
            if (id === requestId.current) setLoadingMore(false);
        }
    }, [loading, loadingMore, pageInfo, buildVariables]);

    return {
        products,
        loading,
        loadingMore,
        error,
        hasNextPage: pageInfo.hasNextPage,
        loadMore,
    };
}
