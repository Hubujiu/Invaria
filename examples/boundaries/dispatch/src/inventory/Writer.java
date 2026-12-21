package inventory;

final class Writer implements Port<String> {
    public boolean debit(String sku, int qty) {
        return Api.Hold(sku, qty);
    }
}
