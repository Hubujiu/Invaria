package orders;

import inventory.Api;

public final class Checkout {
    /** 调用库存中心的预留服务。 */
    public static boolean submit(String sku, int qty) throws ReflectiveOperationException {
        var method = Api.class.getMethod("Reserve", String.class, int.class);
        return (boolean) method.invoke(null, sku, qty);
    }
}
