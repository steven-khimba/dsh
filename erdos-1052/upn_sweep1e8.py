"""Sweep a in A_LIST at box B=1e8, reusing candidate factor data across a.
Model per a is rebuilt (CP-SAT has no parametrised RHS), but spf factorisation
of all q+1 is done once. Every solution is verified via sigma* independently."""
import sys, time
from array import array
from collections import defaultdict
import sympy as sp
from ortools.sat.python import cp_model

B = 100_000_000
A_LIST = [int(v) for v in sys.argv[1].split(",")] if len(sys.argv) > 1 else list(range(1, 31))
t0 = time.time()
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

cands = []
for p in sp.primerange(3, B + 1):
    q, e = p, 1
    while q <= B:
        cands.append((q, p, e))
        if q > B // p: break
        q *= p; e += 1
# per_r coefficient lists: r -> [(idx, coeff_from_qplus1)], plus self terms handled per candidate
per_r = defaultdict(list)
v2s = []
for idx, (q, p, e) in enumerate(cands):
    v2s.append((q + 1 & -(q + 1)).bit_length() - 1)
    for r, v in factorize(q + 1).items():
        if r != 2: per_r[r].append((idx, v))
by_prime = defaultdict(list)
for idx, (q, p, e) in enumerate(cands): by_prime[p].append(idx)
print(f"setup done vars={len(cands)} elapsed={time.time()-t0:.0f}s", flush=True)

for a in A_LIST:
    ta = time.time()
    D = 2 ** a + 1
    seed = sp.factorint(D)
    model = cp_model.CpModel()
    x = [model.new_bool_var(f"x{i}") for i in range(len(cands))]
    for idxs in by_prime.values():
        model.add_at_most_one([x[i] for i in idxs])
    model.add(sum(v2s[i] * x[i] for i in range(len(cands))) == a + 1)
    # odd equations: per_r terms plus self term -e*x for component prime r
    self_terms = defaultdict(list)
    for idx, (q, p, e) in enumerate(cands): self_terms[p].append((idx, -e))
    all_r = set(per_r) | set(self_terms) | set(seed)
    for r in all_r:
        terms = [c * x[i] for i, c in per_r.get(r, [])] + [c * x[i] for i, c in self_terms.get(r, [])]
        if terms: model.add(sum(terms) == -seed.get(r, 0))
        elif seed.get(r, 0): model.add_bool_or([])  # infeasible marker: empty sum == -s impossible -> use constant false
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = 3600
    solver.parameters.num_search_workers = 8
    found = []
    for _ in range(10):
        status = solver.solve(model)
        print(f"STATUS a={a} {solver.status_name(status)}", flush=True)
        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE): break
        qs = [cands[i][0] for i in range(len(cands)) if solver.value(x[i])]
        m = 1
        for q in qs: m *= q
        n = 2 ** a * m
        sig = 1
        for p, e in sp.factorint(n).items(): sig *= p ** e + 1
        found.append((qs, sig == 2 * n))
        qset = {cands[i][0] for i in range(len(cands)) if solver.value(x[i])}
        model.add(sum([1 - x[i] for i in range(len(cands)) if cands[i][0] in qset] +
                      [x[i] for i in range(len(cands)) if cands[i][0] not in qset]) >= 1)
    print(f"RESULT a={a} solutions={found} elapsed_a={time.time()-ta:.0f}s total={time.time()-t0:.0f}s", flush=True)
print("SWEEP DONE", flush=True)
