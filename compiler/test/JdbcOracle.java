// Only for trusted fixtures. CI for a target repository never loads a driver.
import java.sql.*;
import java.util.List;
import java.util.ArrayList;
import java.util.Properties;
import java.util.concurrent.*;

public final class JdbcOracle extends org.sqlite.JDBC {
    private static final String URL = "jdbc:sqlite:warehouse.db";
    private static final List<String> events = new CopyOnWriteArrayList<>();

    // Capture row changes on every connection, including rolled back statements.
    @Override public Connection connect(String url, Properties properties) throws SQLException {
        var connection = super.connect(url, properties);
        if (connection instanceof org.sqlite.SQLiteConnection db) {
            db.setBusyTimeout(15000);
            db.addUpdateListener((kind,base,table,row) ->
                events.add(base.equals("main") && table.equals("warehouse_stock") ?
                    kind.name() : "unexpected:" + base + "." + table));
        }
        return connection;
    }

    static void reset(Statement db) throws SQLException {
        db.executeUpdate("DELETE FROM warehouse_stock");
        db.executeUpdate("INSERT INTO warehouse_stock VALUES ('tea',12)");
        events.clear();
    }

    static void record(Statement db, String name) throws SQLException {
        try (var rows = db.executeQuery("SELECT quantity FROM warehouse_stock WHERE sku='tea'")) {
            String qty = rows.next() ? rows.getString(1) : "null";
            System.out.println(name + "\t" + String.join(",", events) + "\t" + qty);
        }
    }

    static void race(Statement db) throws Exception {
        reset(db);
        var pool = Executors.newFixedThreadPool(8);
        try {
            List<Future<Boolean>> results = new ArrayList<>();
            for (int i = 0; i < 32; i++) results.add(pool.submit(() -> orders.Checkout.submit("tea", 1)));
            int successful = 0;
            for (var result : results) if (result.get()) successful++;
            assert successful == 12;
            record(db, "concurrent");
        } finally {
            pool.shutdownNow();
        }
    }

    public static void main(String[] probes) throws Exception {
        Class.forName("org.sqlite.JDBC");
        DriverManager.deregisterDriver(DriverManager.getDriver(URL));
        DriverManager.registerDriver(new JdbcOracle());
        try (var c = DriverManager.getConnection(URL); var db = c.createStatement()) {
            var meta = c.getMetaData();
            System.out.println(System.getProperty("java.version") + "\t" +
                meta.getDriverVersion() + "\t" + meta.getDatabaseProductVersion());
            assert catalog.Report.remaining("tea") == 12;  // Seeded by the SQLAlchemy fixture
            record(db, "fromPython");
            for (String id : probes) {
                reset(db);
                catalog.Probes.class.getMethod(id, String.class, String.class)
                    .invoke(null, "UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'", URL);
                record(db, id);
            }
            reset(db);
            assert catalog.Bypass.remaining("tea") == 0;
            record(db, "bypass");
            reset(db);
            assert catalog.Switch.remaining("tea", false) == 12;
            record(db, "choiceRead");
            assert catalog.Switch.remaining("tea", true) == 0;
            record(db, "choiceWrite");
            race(db);
            reset(db);
            assert !orders.Checkout.submit("tea", -2);
            assert !orders.Checkout.submit("tea", 13);
            assert !orders.Checkout.submit("absent", 1);
            assert catalog.Report.remaining("tea") == 12;
            record(db, "rejected");
            assert orders.Checkout.submit("tea", 3);
            assert catalog.Report.remaining("tea") == 9;
            record(db, "owner");
        }
    }
}
