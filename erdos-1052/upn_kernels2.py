"""Closed component sets (q<=Q, size<=K) with debt deficiency
d_p = e_p - sum_i v_p(q_i+1) >= 0 for all p in support.
A UPN containing this kernel needs v_p(2^a+1) >= d_p from the seed
(exactly d_p if no other component produces p)."""
import itertools, sys
import sympy as sp
from fractions import Fraction

Q = int(sys.argv[1]) if len(sys.argv) > 1 else 500
K = int(sys.argv[2]) if len(sys.argv) > 2 else 4
comps = []
for p in sp.primerange(3, Q + 1):
    q, e = p, 1
    while q <= Q:
        comps.append((q, p, e))
        if q > Q // p: break
        q *= p; e += 1

def odd_factors(n):
    return {p: v for p, v in sp.factorint(n).items() if p != 2}

rows = []
for size in range(1, K + 1):
    for subset in itertools.combinations(comps, size):
        if len({c[1] for c in subset}) != size: continue
        support = {c[1] for c in subset}
        debt, ok = {}, True
        for q, p, e in subset:
            for r, v in odd_factors(q + 1).items():
                if r not in support: ok = False; break
                debt[r] = debt.get(r, 0) + v
            if not ok: break
        if not ok: continue
        exp = {p: e for q, p, e in subset}
        defi = {p: exp[p] - debt.get(p, 0) for p in support}
        if any(v < 0 for v in defi.values()): continue
        T = sum(sp.factorint(q + 1)[2] if 2 in sp.factorint(q + 1) else 0 for q, p, e in subset)
        # v2 sum:
        T = 0
        for q, p, e in subset:
            x = q + 1
            while x % 2 == 0: x //= 2; T += 1
        prod = Fraction(1, 1)
        for q, p, e in subset: prod *= Fraction(q + 1, q)
        rows.append((subset, defi, T, prod))

print(f"Q={Q} K={K}: {len(rows)} closed deficiency>=0 kernels")
for subset, defi, T, prod in rows[:40]:
    print(" ", [(q, p, e) for q, p, e in subset], "deficit", defi, "sum_v2", T, "prod", float(prod))
