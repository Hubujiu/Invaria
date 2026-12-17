package queue

func state(free int) string {
	if free < 0 {
		return "CLOSED"
	}
	if free == 0 {
		return "WAITING"
	}
	return "READY"
}

func Submit(free int, show func(string)) {
	ticket := state(free)
	switch ticket {
	case "READY":
		show("enter")
	case "CLOSED":
		show("leave")
	}
}

func Complete(free int, show func(string)) {
	switch state(free) {
	case "READY":
		show("enter")
	case "CLOSED":
		show("leave")
	case "WAITING":
		show("queue")
	}
}
