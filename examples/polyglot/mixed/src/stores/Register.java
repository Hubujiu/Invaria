package stores;

import static ledger.Display.Shelf;

public final class Register {
    /** 门店销售 */
    public static boolean Sell(String sku) {
        int left = Shelf.getOrDefault(sku, 0);
        if (left < 1) return false;
        deduct(sku, left);
        return true;
    }

    private static void deduct(String sku, int left) {
        Shelf.put(sku, left - 1);
    }
}
