package store;

import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;

public final class Demo {
    private static final Checkout service = new Checkout();

    private static Callable<Checkout.Result> task(Stock stock, CyclicBarrier start) {
        return () -> {
            start.await();
            return service.submit(List.of(stock), 1);
        };
    }

    private static int accepted(Stock first, Stock second) throws Exception {
        var pool = Executors.newFixedThreadPool(2);
        try {
            var start = new CyclicBarrier(2);
            var a = pool.submit(task(first, start));
            var b = pool.submit(task(second, start));
            return (a.get() == Checkout.Result.RESERVED ? 1 : 0)
                 + (b.get() == Checkout.Result.RESERVED ? 1 : 0);
        } finally {
            pool.shutdownNow();
        }
    }

    public static void main(String[] args) throws Exception {
        var a = new Stock("A", 1);
        var b = new Stock("A", 1);
        var c = new Stock("A", 1);
        int shared = accepted(a, a);
        int separate = accepted(b, c);
        var d = new Stock("A", 1);
        var second = service.submit(List.of(a, d), 1);
        var empty = service.submit(List.of(a, d), 1);
        var invalid = service.submit(List.of(d), 0);
        if (shared != 1 || separate != 2 || a.available() != 0 || b.available() != 0
                || c.available() != 0 || d.available() != 0 || second != Checkout.Result.RESERVED
                || empty != Checkout.Result.INSUFFICIENT_STOCK || invalid != Checkout.Result.INVALID_QUANTITY) {
            throw new AssertionError("Unexpected reservation outcome");
        }
        System.out.printf("shared=%d separate=%d second=%s empty=%s invalid=%s%n",
                          shared, separate, second, empty, invalid);
    }
}
