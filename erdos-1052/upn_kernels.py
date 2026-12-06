"""Enumerate closed cycle kernels: sets of odd prime-power components
(q <= Q, size <= K) such that every odd prime divisor of every q+1 lies
in the set's prime support AND debt holds exactly: e_p = sum_i v_p(q_i+1)
for every p in support (seed-free kernels), plus record product."""
import itertools, sys
import sympy as sp
from fractions import Fraction

Q = int(sys.argv[1]) if len(sys.argv) > 1 else 200
K = int(sys.argv[2]) if len(sys.argv) > 2 else 4

comps = []  # (q, p, e)
for p in sp.primerange(3, Q + 1):
    q = p
    e = 1
    while q <= Q:
        comps.append((q, p, e))
        if q > Q // p: break
        q *= p; e += 1

def odd_factors(n):
    return {p: v for p, v in sp.factorint(n).items() if p != 2}

found = []
for size in range(1, K + 1):
    for subset in itertools.combinations(comps, size):
        primes = [c[1] for c in subset]
        if len(set(primes)) != size: continue
        support = set(primes)
        # closure
        ok = True
        debt = {}
        for q, p, e in subset:
            for r, v in odd_factors(q + 1).items():
                if r not in support: ok = False; break
                debt[r] = debt.get(r, 0) + v
            if not ok: break
        if not ok: continue
        exp = {p: e for q, p, e in subset}
        if debt == exp:
            prod = Fraction(1, 1)
            for q, p, e in subset: prod *= Fraction(q + 1, q)
            found.append((subset, prod))

print(f"Q={Q} K={K}: {len(found)} seed-free exact kernels")
for subset, prod in found:
    print(" kernel", [(q, p, e) for q, p, e in subset], "product=", prod, float(prod))
