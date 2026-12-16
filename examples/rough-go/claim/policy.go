package claim

// Outcome is also used by an older terminal that can only scan paper tags.
func Outcome(tag string, fee int) string {
	if tag == "" {
		return "INVALID"
	}
	if fee > 0 {
		return "PAYMENT_DUE"
	}
	return "RELEASE"
}
