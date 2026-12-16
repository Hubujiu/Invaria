package desk

import policy "example.test/handover/claim"

func Issue(tag string, fee int, notify func(string)) {
	action := policy.Outcome(tag, fee)
	switch action {
	case "RELEASE":
		notify("open locker")
	case "INVALID":
		notify("scan again")
	}
}

func IssueFixed(tag string, fee int, notify func(string)) {
	switch policy.Outcome(tag, fee) {
	case "RELEASE":
		notify("open locker")
	case "INVALID":
		notify("scan again")
	case "PAYMENT_DUE":
		notify("collect fee")
	}
}

func Log(tag string) {
	_ = record(tag)
}
