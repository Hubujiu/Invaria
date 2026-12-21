package inventory;

import java.sql.DriverManager;
import java.sql.SQLException;

public final class Api {
    /** 接受预留申请，件数必须为正。 */
    public static boolean Reserve(String sku, int qty) throws SQLException {
        return qty > 0 && Hold(sku, qty);
    }

    /** 仅在库存充足时扣减，检查和扣减在同一条语句中完成。 */
    static boolean Hold(String sku, int qty) throws SQLException {
        final String debit = "UPDATE warehouse_stock SET quantity=quantity-? " +
                             "WHERE sku=? AND quantity>=?";
        try (var db = DriverManager.getConnection("jdbc:sqlite:warehouse.db");
             var update = db.prepareStatement(debit)) {
            update.setInt(1, qty);
            update.setString(2, sku);
            update.setInt(3, qty);
            return update.executeUpdate() == 1;
        }
    }
}
