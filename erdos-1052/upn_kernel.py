"""Kernel-stratified CP-SAT: fixed a, box B, repeated-prime set = {K} only.
Candidates: K^e (e>=2 must be available; solution must include one) and
p^1 for every other odd prime p<=B. Exact valuation linearisation."""
import sys, time
from array import array
from collections import defaultdict
import sympy as sp
from ortools.sat.python import cp_model

def run(a, B, KSET, seconds=120):
    KSET = set(KSET)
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
    D = 2 ** a + 1
    seed = sp.factorint(D)
    cands = []
    for p in sp.primerange(3, B + 1):
        if p in KSET:
            q, e = p * p, 2
            while q <= B:
                cands.append((q, p, e))
                if q > B // p: break
                q *= p; e += 1
            cands.append((p, p, 1))  # 3^1 also allowed as component (kernel needs e>=2 present, enforced below)
        else:
            cands.append((p, p, 1))
    model = cp_model.CpModel()
    x = {q: model.new_bool_var(f"x{q}") for q, p, e in cands}
    by_prime = defaultdict(list)
    for q, p, e in cands: by_prime[p].append(q)
    for qs in by_prime.values(): model.add_at_most_one([x[q] for q in qs])
    # kernel: exactly the K-component with e>=2 chosen (S={K}: K present with e>=2)
    for K in KSET:
        kernel_vars = [x[q] for q, p, e in cands if p == K and e >= 2]
        model.add(sum(kernel_vars) == 1)
    def v2(n):
        t = 0
        while n % 2 == 0: n //= 2; t += 1
        return t
    model.add(sum(v2(q + 1) * x[q] for q, p, e in cands) == a + 1)
    per_r = defaultdict(list)
    for q, p, e in cands:
        for r, v in factorize(q + 1).items():
            if r != 2: per_r[r].append(v * x[q])
        per_r[p].append(-e * x[q])
    for r, terms in per_r.items():
        model.add(sum(terms) == -seed.get(r, 0))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = seconds
    solver.parameters.num_search_workers = 8
    status = solver.solve(model)
    out = [a, solver.status_name(status)]
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        qs = [q for q, p, e in cands if solver.value(x[q])]
        m = 1
        for q in qs: m *= q
        n = 2 ** a * m
        sig = 1
        for p, e in sp.factorint(n).items(): sig *= p ** e + 1
        out.append((qs, n, sig == 2 * n))
    return out

if __name__ == "__main__":
    KSET = [int(v) for v in sys.argv[1].split(",")]; B = int(sys.argv[2])
    a_list = [int(v) for v in sys.argv[3].split(",")]
    secs = int(sys.argv[4]) if len(sys.argv) > 4 else 60
    for a in a_list:
        print("RESULT", run(a, B, KSET, secs), flush=True)
