package store;

final class Stock {
    private final String sku;
    private int available;

    Stock(String sku, int available) {
        this.sku = sku;
        this.available = available;
    }

    String sku() {
        return sku;
    }

    synchronized boolean reserve(int units) {
        if (units <= 0 || units > available) {
            return false;
        }
        available -= units;
        return true;
    }

    synchronized int available() {
        return available;
    }
}
