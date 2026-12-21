namespace Shop {
    public static class Orders {
        public static bool Checkout(int sku, int qty) {
            return Inventory.Reserve(sku, qty);
        }
    }
}
