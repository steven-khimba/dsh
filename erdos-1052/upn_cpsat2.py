"""CP-SAT component-box UPN model v2: SPF-sieve factorisation, box B up to 1e7+.
Same exact valuation linearisation as upn_cpsat.py."""
import sys, time
from array import array
from collections import defaultdict
import sympy as sp
from ortools.sat.python import cp_model

def solve(a, B, seconds=300, max_solutions=50):
    t0 = time.time()
    # spf up to B+1
    spf = array('I', range(B + 2))
    i = 2
    while i * i <= B + 1:
        if spf[i] == i:
            for j in range(i * i, B + 2, i):
                if spf[j] == j: spf[j] = i
        i += 1
    def factorize(n):
        f = {}
        while n > 1:
            p = spf[n]; c = 0
            while n % p == 0: n //= p; c += 1
            f[p] = c
        return f
    def v2(n):
        return (n & -n).bit_length() - 1 if n % 2 == 0 else 0

    D = 2 ** a + 1
    seed = factorize(D) if D <= B + 1 else sp.factorint(D)
    cands = []
    for p in sp.primerange(3, B + 1):
        q, e = p, 1
        while q <= B:
            cands.append((q, p, e))
            if q > B // p: break
            q *= p; e += 1
    print(f"a={a} B={B} vars={len(cands)} build_sieve={time.time()-t0:.1f}s", flush=True)
    model = cp_model.CpModel()
    x = {q: model.new_bool_var(f"x{q}") for q, p, e in cands}
    by_prime = defaultdict(list)
    for q, p, e in cands: by_prime[p].append(q)
    for qs in by_prime.values(): model.add_at_most_one([x[q] for q in qs])
    model.add(sum(v2(q + 1) * x[q] for q, p, e in cands) == a + 1)
    per_r = defaultdict(list)
    for q, p, e in cands:
        for r, v in factorize(q + 1).items():
            if r != 2: per_r[r].append(v * x[q])
        per_r[p].append(-e * x[q])
    for r, terms in per_r.items():
        model.add(sum(terms) == -seed.get(r, 0))
    print(f"model built {time.time()-t0:.1f}s constraints done", flush=True)
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = seconds
    solver.parameters.num_search_workers = 8
    sols = []
    for _ in range(max_solutions):
        status = solver.solve(model)
        print(" status:", solver.status_name(status), f"elapsed={time.time()-t0:.1f}s", flush=True)
        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE): break
        qs = [q for q, p, e in cands if solver.value(x[q])]
        m = 1
        for q in qs: m *= q
        n = 2 ** a * m
        sig = 1
        for p, e in sp.factorint(n).items(): sig *= p ** e + 1
        print(f" SOLUTION qs={qs} verified={sig == 2*n}", flush=True)
        sols.append(qs)
        qset = set(qs)
        model.add(sum([1 - x[q] for q in qs] + [x[q] for q, p, e in cands if q not in qset]) >= 1)
    print(f"total solutions: {len(sols)}")
    return sols

if __name__ == "__main__":
    a = int(sys.argv[1]); B = int(sys.argv[2]) if len(sys.argv) > 2 else 10 ** 7
    secs = int(sys.argv[3]) if len(sys.argv) > 3 else 300
    solve(a, B, seconds=secs)
