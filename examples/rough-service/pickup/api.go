package pickup

import "net/http"

func decision(paid bool, collected bool) int {
	if collected {
		return http.StatusConflict
	}
	if !paid {
		return http.StatusPaymentRequired
	}
	return http.StatusNoContent
}

func release(w http.ResponseWriter, r *http.Request) {
	paid := r.FormValue("paid") == "yes"
	collected := r.FormValue("collected") == "yes"
	w.WriteHeader(decision(paid, collected))
}

func NewMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /devices/{serial}/release", release)
	return mux
}

type auditLog struct{ labels []string }

func (l *auditLog) HandleFunc(name string, handler http.HandlerFunc) {
	l.labels = append(l.labels, name)
}

func remember(mux *auditLog) {
	mux.HandleFunc("/devices/audit", release)
}
