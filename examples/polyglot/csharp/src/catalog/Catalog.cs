namespace Shop {
    public static class Catalog {
        public static int Available(int sku) {
            return sku >= 0 && sku < 2 ? Ledger.Stock[sku] : 0;
        }
    }
}
