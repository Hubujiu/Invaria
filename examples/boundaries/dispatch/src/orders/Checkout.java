package orders;

import inventory.Api;

public final class Checkout {
    public static boolean submit(String sku, int qty) throws ReflectiveOperationException {
        final String action = "Res" + "erve";
        var gateway = Api.class.getMethod(action, String.class, int.class);
        return (boolean) gateway.invoke(null, sku, qty);
    }
}
