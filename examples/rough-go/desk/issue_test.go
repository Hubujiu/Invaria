package desk

import "testing"

func TestFee(t *testing.T) {
	var status string
	show := func(s string) { status = s }
	Issue("A-12", 10, show)
	if status != "" {
		t.Fatal("legacy terminal unexpectedly notified")
	}
	IssueFixed("A-12", 10, show)
	if status != "collect fee" {
		t.Fatalf("missing payment prompt, got %q", status)
	}
	if LogFixed("") == nil {
		t.Fatal("missing tag went unnoticed")
	}
}
