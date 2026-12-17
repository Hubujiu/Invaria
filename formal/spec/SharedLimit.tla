--------------------------- MODULE SharedLimit ---------------------------
EXTENDS Integers, FiniteSets
CONSTANTS Initial, Policy
Clients == 1..2
ASSUME Initial = 1 /\ Policy \in {"risk", "fixed", "base", "split", "cas"}
VARIABLES left, pc, seen, granted
(*
  Both clients request one unit from the same resource.
  pc 0 = start, 1 = read, 2 = done, 3 = a failed CAS supplied a fresh value.
  A synchronous decision is a single transition. Retry is visible to explain
  the next condition check. With these bounds the other client is already done.
*)
Init ==
    /\ left = Initial
    /\ pc = <<0, 0>>
    /\ seen = <<-1, -1>>
    /\ granted = {}

Read(c) ==
    /\ pc[c] = 0
    /\ pc' = [pc EXCEPT ![c] = 1]
    /\ seen' = [seen EXCEPT ![c] = left]
    /\ UNCHANGED <<left, granted>>

Value(c) == IF Policy \in {"fixed", "base"} THEN left ELSE seen[c]
Finish(c) == pc' = [pc EXCEPT ![c] = 2] /\ UNCHANGED seen
Grant(c) ==
    /\ pc[c] \in {1, 3}
    /\ Value(c) >= 1
    /\ (IF Policy = "cas" THEN seen[c] = left ELSE TRUE)
    /\ left' = (IF Policy = "risk" THEN seen[c] ELSE left) - 1
    /\ granted' = granted \cup {c}
    /\ Finish(c)

Reject(c) ==
    /\ pc[c] \in {1, 3}
    /\ Value(c) < 1
    /\ UNCHANGED <<left, granted>>
    /\ Finish(c)

Retry(c) ==
    /\ Policy = "cas"
    /\ pc[c] \in {1, 3}
    /\ seen[c] >= 1 /\ seen[c] # left
    /\ seen' = [seen EXCEPT ![c] = left]
    /\ pc' = [pc EXCEPT ![c] = 3]
    /\ UNCHANGED <<left, granted>>

Next == \E c \in Clients : Read(c) \/ Grant(c) \/ Reject(c) \/ Retry(c)
Done == \A c \in Clients : pc[c] = 2
NoOversell == Cardinality(granted) <= Initial
NonNegative == left >= 0
Conservation == left + Cardinality(granted) = Initial
NoStuck == Done \/ ENABLED Next
=============================================================================
