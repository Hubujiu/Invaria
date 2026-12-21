package catalog;

import java.sql.*;

public final class Report {
    /** 报表只展示指定商品的库存余额。 */
    public static int remaining(String sku) throws SQLException {
        try (var db = DriverManager.getConnection("jdbc:sqlite:warehouse.db");
             var query = db.prepareStatement("SELECT quantity FROM warehouse_stock WHERE sku=?")) {
            query.setString(1, sku);
            try (var rows = query.executeQuery()) {
                return rows.next() ? rows.getInt(1) : 0;
            }
        }
    }
}
