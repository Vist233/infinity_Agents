-(* Model of src/slot-leases.ts: concurrent runs on one host claiming CPU slots under a lock file.
 * Explicit modeling boundaries:
 * - Threads and Wanted are modeled as uniform constants across runs (the code also supports heterogeneous threadsPerJob and memory budgets).
 * - Locked = TRUE models an uncontended atomic lock (the code's withLock falls back after 2 s wait and reclaims stale locks after 10 s). *)
---------------------------- MODULE SlotLeases -----------------------------
(* src/slot-leases.ts claimSlots: a run reads the other live leases, accounts
   for cores reserved (slots * Threads), takes min(wanted, floor((cores - held) / Threads))
   (at least 1), and writes its lease; release removes it. Runs start concurrently on one machine.
   Constants:
     Locked       (FALSE: read and write are two steps, pre-2026-12-01),
     CountOthers  (FALSE: each run counts all cores, before leases),
     AccountCores (FALSE: legacy bug deducting lease.slots instead of lease.slots * Threads). *)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs, Cores, Threads, Wanted, Locked, CountOthers, AccountCores

VARIABLES pc, seen, lease
vars == <<pc, seen, lease>>

Sum(f, S) == LET RECURSIVE S1(_) S1(T) == IF T = {} THEN 0 ELSE LET x == CHOOSE x \in T : TRUE IN f[x] + S1(T \ {x}) IN S1(S)
HeldSlots(r) == Sum(lease, Runs \ {r})
HeldCores(r) == HeldSlots(r) * Threads
Rem(h) == IF Cores > h THEN Cores - h ELSE 0
AvailSlots(r) ==
  IF ~CountOthers THEN Wanted
  ELSE IF AccountCores THEN Rem(HeldCores(r)) \div Threads
  ELSE Rem(HeldSlots(r))
Take(avail) == IF Wanted < avail THEN Wanted ELSE IF avail > 1 THEN avail ELSE 1
Live == {r \in Runs : pc[r] = "live"}

Init == pc = [r \in Runs |-> "idle"] /\ seen = [r \in Runs |-> 0] /\ lease = [r \in Runs |-> 0]

Read(r) == /\ pc[r] = "idle"
           /\ IF Locked
                THEN /\ lease' = [lease EXCEPT ![r] = Take(AvailSlots(r))]
                     /\ pc' = [pc EXCEPT ![r] = "live"] /\ UNCHANGED seen
                ELSE /\ seen' = [seen EXCEPT ![r] = AvailSlots(r)]
                     /\ pc' = [pc EXCEPT ![r] = "read"] /\ UNCHANGED lease
Write(r) == /\ pc[r] = "read" /\ lease' = [lease EXCEPT ![r] = Take(seen[r])]
            /\ pc' = [pc EXCEPT ![r] = "live"] /\ UNCHANGED seen
Release(r) == /\ pc[r] = "live" /\ lease' = [lease EXCEPT ![r] = 0]
              /\ pc' = [pc EXCEPT ![r] = "gone"] /\ UNCHANGED seen

Next == (\E r \in Runs : Read(r) \/ Write(r) \/ Release(r)) \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* Total reserved cores never exceed Cores plus the minimum 1 slot (Threads cores) guaranteed to each additional live run.
NoOvercommit == Live # {} => Sum(lease, Runs) * Threads <= Cores + (Cardinality(Live) - 1) * Threads
=============================================================================
