package catalog;

import static ledger.Data.Stock;

public final class Availability {
    public static int Available(String sku) {
        return Stock.getOrDefault(sku, 0);
    }
}
