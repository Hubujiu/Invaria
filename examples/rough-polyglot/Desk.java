import java.util.List;

public final class Desk {
    private static String state(int free) {
        if (free < 0) return "CLOSED";
        if (free == 0) return "WAITING";
        return "READY";
    }

    public static void submit(int free, List<String> signs) {
        String ticket = state(free);
        switch (ticket) {
            case "READY": signs.add("enter"); break;
            case "CLOSED": signs.add("leave"); break;
        }
    }

    public static void complete(int free, List<String> signs) {
        String ticket = state(free);
        if (ticket.equals("READY")) signs.add("enter");
        else if (ticket.equals("CLOSED")) signs.add("leave");
        else signs.add("queue");
    }
}
