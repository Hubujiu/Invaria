package store;

import java.util.List;

final class Checkout {
    enum Result { INVALID_QUANTITY, RESERVED, INSUFFICIENT_STOCK }

    Result submit(List<Stock> candidates, int units) {
        if (units <= 0) {
            return Result.INVALID_QUANTITY;
        }
        for (Stock stock : candidates) {
            if (stock.reserve(units)) {
                return Result.RESERVED;
            }
        }
        return Result.INSUFFICIENT_STOCK;
    }
}
