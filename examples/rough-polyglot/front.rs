fn state(free: i32) -> &'static str {
    if free < 0 {
        return "CLOSED";
    }
    if free == 0 { "WAITING" } else { "READY" }
}

pub fn submit(free: i32, show: fn(&str)) {
    let ticket = state(free);
    if ticket == "READY" {
        show("enter");
    } else if ticket == "CLOSED" {
        show("leave");
    }
}

pub fn complete(free: i32) -> &'static str {
    match state(free) {
        "READY" => "enter",
        "CLOSED" => "leave",
        _ => "queue",
    }
}
