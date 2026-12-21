package inventory;

import static ledger.Data.Stock;

public final class Api {
    /** 预留库存 */
    public static boolean Reserve(String sku, int qty) {
        Port<String> port = new Writer();
        return qty > 0 && port.debit(sku, qty);
    }

    public static boolean Hold(String sku, int qty) {
        int available = Stock.getOrDefault(sku, 0);
        if (available < qty) return false;
        Stock.put(sku, available - qty);
        return true;
    }
}
