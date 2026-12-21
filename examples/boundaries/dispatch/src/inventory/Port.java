package inventory;

interface Port<T> {
    boolean debit(T sku, int qty);
}
