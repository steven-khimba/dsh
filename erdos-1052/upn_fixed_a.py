"""Fixed-a search: odd prime-power components q_i (distinct primes),
prod(1+1/q_i) = R_a exactly, sum v2(q_i+1) <= a+1 (auto if equality holds,
used here as a component-count/budget prune). DFS ascending primes."""
import sys
from fractions import Fraction
import sympy as sp

def search(a, qmax=10**7):
    target = Fraction(2 ** (a + 1), 2 ** a + 1)
    primes = list(sp.primerange(3, 100000))
    hits, nodes = [], 0

    def dfs(pidx, prod, tsum, chosen):
        nonlocal nodes
        nodes += 1
        if prod == target:
            hits.append(list(chosen))
            return
        if prod > target or tsum >= a + 1:
            return
        # upper bound on remaining product: at most (a+1-tsum) more components,
        # largest factors come from smallest remaining primes
        r = a + 1 - tsum
        bound = prod
        cnt = 0
        j = pidx
        while cnt < r and j < len(primes):
            bound *= Fraction(primes[j] + 1, primes[j])
            cnt += 1
            j += 1
            if bound >= target:
                break
        if bound < target:
            return
        for i in range(pidx, len(primes)):
            p = primes[i]
            q = p
            while q <= qmax:
                f = Fraction(q + 1, q)
                if prod * f > target:
                    # larger q gives smaller f; a higher exponent may still fit
                    if q > qmax // p:
                        break
                    q *= p
                    continue
                # v2(q+1)
                x, t = q + 1, 0
                while x % 2 == 0:
                    x //= 2
                    t += 1
                if tsum + t <= a + 1:
                    chosen.append(q)
                    dfs(i + 1, prod * f, tsum + t, chosen)
                    chosen.pop()
                if q > qmax // p:
                    break
                q *= p
            # prune: if even p alone overshoots with smallest factor path... continue

    dfs(0, Fraction(1, 1), 0, [])
    return hits, nodes

for a in range(1, int(sys.argv[1]) + 1):
    hits, nodes = search(a)
    print(f"a={a}: nodes={nodes} hits={hits}", flush=True)
    for qs in hits:
        m = 1
        for q in qs:
            m *= q
        print(f"   n = {2**a * m}  odd components {qs}")
