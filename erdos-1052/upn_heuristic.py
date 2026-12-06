"""Heuristic census: enumerate odd component sets (prime powers, distinct
primes, q<=Q) with prod(1+1/q) < 2. For each set, T=sum v2(q+1) determines
a=T-1 and target R_a. A set is a UPN odd part iff prod == R_a exactly.
Heuristic weight: treat log prod as a continuous variable with local
density; the chance a 'random' set with these q's hits its exact target
is ~ (d log prod granularity) ~ prod(1/q_i) / something. We report:
- counts by component number k
- sum of 1/m over sets with prod in [1.8,2) as a crude expected-hits proxy
- the exact hits found (must be the known odd parts)."""
import sys
from fractions import Fraction
import sympy as sp

Q = int(sys.argv[1]) if len(sys.argv) > 1 else 200
pps = []
for p in sp.primerange(3, Q + 1):
    q = p
    while q <= Q:
        pps.append((q, p))
        if q > Q // p: break
        q *= p
pps.sort()

from collections import Counter
counts = Counter()
hits = []
proxy = 0.0   # sum 1/m for sets with prod in [1.8,2)
nodes = 0

def dfs(start, prod, tsum, chosen, used, m):
    global nodes, proxy
    nodes += 1
    if chosen:
        a = tsum - 1
        if a >= 1 and prod == Fraction(2 ** (a + 1), 2 ** a + 1):
            hits.append((a, list(chosen)))
        if prod >= Fraction(9, 5):
            proxy += 1.0 / m
        counts[len(chosen)] += 1
    for i in range(start, len(pps)):
        q, p = pps[i]
        if p in used: continue
        new = prod * Fraction(q + 1, q)
        if new >= 2: continue
        x, t = q + 1, 0
        while x % 2 == 0: x //= 2; t += 1
        chosen.append(q); used.add(p)
        dfs(i + 1, new, tsum + t, chosen, used, m * q)
        chosen.pop(); used.discard(p)

dfs(0, Fraction(1, 1), 0, [], set(), 1)
print(f"Q={Q} nodes={nodes}")
print("sets by k:", dict(sorted(counts.items())))
print(f"heuristic proxy sum 1/m over prod in [1.8,2): {proxy:.4f}")
print("exact hits (a, odd components):", hits)
