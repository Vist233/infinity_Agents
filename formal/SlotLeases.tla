----------------------------- MODULE SlotLeases -----------------------------
(* src/slot-leases.ts claimSlots: a run reads the other live leases, takes
   min(wanted, cores - held) (at least 1), and writes its lease; release
   removes it. Runs start concurrently on one machine.
   Constants: Locked (read and write are one step, under a lock),
   CountOthers (FALSE: each run counts all cores, the rule before leases). *)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs, Cores, Wanted, Locked, CountOthers

VARIABLES pc, seen, lease
vars == <<pc, seen, lease>>

Sum(f, S) == LET RECURSIVE S1(_) S1(T) == IF T = {} THEN 0 ELSE LET x == CHOOSE x \in T : TRUE IN f[x] + S1(T \ {x}) IN S1(S)
Held(r) == Sum(lease, Runs \ {r})
Take(h) == IF Wanted < Cores - h THEN Wanted ELSE IF Cores - h > 1 THEN Cores - h ELSE 1
Live == {r \in Runs : pc[r] = "live"}

Init == pc = [r \in Runs |-> "idle"] /\ seen = [r \in Runs |-> 0] /\ lease = [r \in Runs |-> 0]

Read(r) == /\ pc[r] = "idle"
           /\ IF Locked
                THEN /\ lease' = [lease EXCEPT ![r] = Take(IF CountOthers THEN Held(r) ELSE 0)]
                     /\ pc' = [pc EXCEPT ![r] = "live"] /\ UNCHANGED seen
                ELSE /\ seen' = [seen EXCEPT ![r] = IF CountOthers THEN Held(r) ELSE 0]
                     /\ pc' = [pc EXCEPT ![r] = "read"] /\ UNCHANGED lease
Write(r) == /\ pc[r] = "read" /\ lease' = [lease EXCEPT ![r] = Take(seen[r])]
            /\ pc' = [pc EXCEPT ![r] = "live"] /\ UNCHANGED seen
Release(r) == /\ pc[r] = "live" /\ lease' = [lease EXCEPT ![r] = 0]
              /\ pc' = [pc EXCEPT ![r] = "gone"] /\ UNCHANGED seen

Next == (\E r \in Runs : Read(r) \/ Write(r) \/ Release(r)) \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* The first run may take every core; each later live run gets what is left, or the one slot always given.
NoOvercommit == Live # {} => Sum(lease, Runs) <= Cores + Cardinality(Live) - 1
=============================================================================
