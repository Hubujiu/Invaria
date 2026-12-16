------------------------------ MODULE CartLines ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Rematch
Clients == {"A", "B"}
VARIABLES phase, found, lines, units, last
vars == <<phase, found, lines, units, last>>

\* Both requests add 2 units of the same variant without forcing a new line.
Init ==
    /\ phase = [c \in Clients |-> "new"]
    /\ found = [c \in Clients |-> FALSE]
    /\ lines = 0
    /\ units = 0
    /\ last = "initial"

Read(c) ==
    /\ phase[c] = "new"
    /\ found' = [found EXCEPT ![c] = (lines = 1)]
    /\ phase' = [phase EXCEPT ![c] = "read"]
    /\ last' = <<"read", c>>
    /\ UNCHANGED <<lines, units>>

\* While holding the lock, each write is atomic. Is its line choice fresh?
Write(c) ==
    LET merge == found[c] \/ (Rematch /\ lines = 1) IN
    /\ phase[c] = "read"
    /\ lines' = IF merge THEN lines ELSE lines + 1
    /\ units' = units + 2
    /\ phase' = [phase EXCEPT ![c] = "done"]
    /\ last' = <<IF merge THEN "merge" ELSE "create", c>>
    /\ UNCHANGED found

Done == \A c \in Clients: phase[c] = "done"
Next == (\E c \in Clients: Read(c) \/ Write(c)) \/ (Done /\ UNCHANGED vars)
OneLine == lines <= 1
CountCorrect == Done => units = 4
=============================================================================
