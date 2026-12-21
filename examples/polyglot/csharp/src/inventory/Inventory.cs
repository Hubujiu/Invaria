namespace Shop {
    public static class Inventory {
        /// 预留库存
        public static bool Reserve(int sku, int qty) {
            return sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty);
        }

        public static bool Hold(int sku, int qty) {
            if (Ledger.Stock[sku] < qty) return false;
            Ledger.Stock[sku] -= qty;
            return true;
        }
    }
}
