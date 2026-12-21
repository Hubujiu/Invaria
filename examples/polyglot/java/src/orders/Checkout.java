package orders;

import inventory.Api;

public final class Checkout {
    public static boolean submit(String sku, int qty) {
        return Api.Reserve(sku, qty);
    }
}
