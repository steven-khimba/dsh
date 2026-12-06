"""Meet-in-the-middle: components q<=Q split in two halves; enumerate all
subset products (Fraction) of each half with prod < R_a and sum v2 <= a+1;
join on prod_left * prod_right == R_a exactly."""
import sys
from fractions import Fraction
import sympy as sp

Q = int(sys.argv[1]) if len(sys.argv) > 1 else 100
A_MAX = int(sys.argv[2]) if len(sys.argv) > 2 else 6

comps = []
for p in sp.primerange(3, Q + 1):
    q, e = p, 1
    while q <= Q:
        comps.append((q, p))
        if q > Q // p: break
        q *= p

def subsets(half, target, budget):
    out = [(Fraction(1, 1), 0, (), frozenset())]
    res = []
    def rec(i, prod, t, chosen, used):
        if i == len(half):
            res.append((prod, t, chosen, used)); return
        rec(i + 1, prod, t, chosen, used)
        q, p = half[i]
        if p not in used:
            new = prod * Fraction(q + 1, q)
            if new <= target:
                x, tt = q + 1, 0
                while x % 2 == 0: x //= 2; tt += 1
                if t + tt <= budget:
                    rec(i + 1, new, t + tt, chosen + (q,), used | {p})
    rec(0, Fraction(1, 1), 0, (), frozenset())
    return res

for a in range(1, A_MAX + 1):
    R = Fraction(2 ** (a + 1), 2 ** a + 1)
    half = len(comps) // 2
    left = subsets(comps[:half], R, a + 1)
    right = subsets(comps[half:], R, a + 1)
    rmap = {}
    for prod, t, chosen, used in right:
        rmap.setdefault(prod, []).append((t, chosen, used))
    hits = []
    for prod, t, chosen, used in left:
        need = R / prod
        for t2, chosen2, used2 in rmap.get(need, []):
            if used.isdisjoint(used2) and (chosen or chosen2):
                qs = sorted(chosen + chosen2)
                m = 1
                for q in qs: m *= q
                hits.append((qs, 2 ** a * m))
    print(f"a={a}: left={len(left)} right={len(right)} hits={sorted(set(h[1] for h in hits))}")
