package orders;

import stores.Register;

public final class Counter {
    public static boolean purchase(String sku) {
        return Register.Sell(sku);
    }
}
