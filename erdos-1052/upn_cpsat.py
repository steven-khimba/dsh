"""CP-SAT component-box model for UPNs at fixed a.
Variables x[q] in {0,1} for odd prime powers q=p^e <= B.
Equations (exact linearisation of D*prod(q+1) = 2^(a+1)*prod q, D=2^a+1):
  for each odd prime r: sum_q v_r(q+1) x_q - sum_e e*x_{r^e} = -v_r(D)
  v2: sum_q v2(q+1) x_q = a+1
  per prime p: sum_e x_{p^e} <= 1
Any solution gives a UPN n=2^a * prod q (verified independently)."""
import sys
from collections import defaultdict
import sympy as sp
from ortools.sat.python import cp_model

def v2(n):
    t = 0
    while n % 2 == 0: n //= 2; t += 1
    return t

def build(a, B):
    D = 2 ** a + 1
    seed = sp.factorint(D)
    cands = []  # (q, p, e)
    for p in sp.primerange(3, B + 1):
        q, e = p, 1
        while q <= B:
            cands.append((q, p, e))
            if q > B // p: break
            q *= p; e += 1
    facs = {}
    primes_r = set(seed)
    for q, p, e in cands:
        f = {r: v for r, v in sp.factorint(q + 1).items() if r != 2}
        facs[q] = f
        primes_r.update(f)
        primes_r.add(p)
    model = cp_model.CpModel()
    x = {q: model.new_bool_var(f"x{q}") for q, p, e in cands}
    by_prime = defaultdict(list)
    for q, p, e in cands: by_prime[p].append(q)
    for p, qs in by_prime.items():
        model.add_at_most_one([x[q] for q in qs])
    # v2 budget
    model.add(sum(v2(q + 1) * x[q] for q, p, e in cands) == a + 1)
    # odd valuation equations (single pass)
    per_r = defaultdict(list)
    for q, p, e in cands:
        for r, v in facs[q].items():
            per_r[r].append(v * x[q])
        per_r[p].append(-e * x[q])
    for r, terms in per_r.items():
        model.add(sum(terms) == -seed.get(r, 0))
    # primes only in seed with no other terms are handled: seed primes are component primes too
    return model, x, cands

def solve(a, B, max_solutions=20, seconds=120):
    model, x, cands = build(a, B)
    print(f"a={a} B={B} vars={len(cands)}", flush=True)
    solutions = []
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = seconds
    solver.parameters.num_search_workers = 8
    for it in range(max_solutions):
        status = solver.solve(model)
        print(" status:", solver.status_name(status), flush=True)
        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            break
        qs = [q for q, p, e in cands if solver.value(x[q])]
        m = 1
        for q in qs: m *= q
        n = 2 ** a * m
        # independent verification
        sig = 1
        for p, e in sp.factorint(n).items(): sig *= p ** e + 1
        ok = sig == 2 * n
        print(f" SOLUTION qs={qs} n={n} verified={ok}", flush=True)
        solutions.append((qs, n, ok))
        # block this exact set (and only it)
        qset = set(qs)
        model.add(sum([1 - x[q] for q in qs] + [x[q] for q, p, e in cands if q not in qset]) >= 1)
    return solutions

if __name__ == "__main__":
    a = int(sys.argv[1]); B = int(sys.argv[2]) if len(sys.argv) > 2 else 10 ** 6
    secs = int(sys.argv[3]) if len(sys.argv) > 3 else 120
    sols = solve(a, B, seconds=secs)
    print(f"total solutions: {len(sols)}")
