package transport

var Inbox = []byte{'a', 'b'}
var Outbox = make([]byte, 2)

func Transfer() int {
    return copy(Outbox, Inbox)
}
