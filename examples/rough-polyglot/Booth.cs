using System;

public static class Booth {
    static string State(int free) =>
        free < 0 ? "CLOSED" : free == 0 ? "WAITING" : "READY";

    public static void Submit(int free, Action<string> show) {
        var ticket = State(free);
        if (ticket == "READY") show("enter");
        else if (ticket == "CLOSED") show("leave");
    }

    public static string Complete(int free) =>
        State(free) switch {
            "READY" => "enter",
            "CLOSED" => "leave",
            _ => "queue"
        };
}
