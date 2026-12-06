"""Fixed-a DFS v2: P1-P5 + P4 (seed-mandatory) + P7 (debt prune).
prod[q] = v_q(D) + sum v_q(p_i^e_i+1) over chosen i; if q already chosen
and prod[q] > e_q, prune (production only grows)."""
import sys, time
from fractions import Fraction
import sympy as sp

_fc={}
def factor_dict(n):
    if n not in _fc: _fc[n]=sp.factorint(n)
    return _fc[n]

def search(a, qmax=10**7):
    D = 2**a + 1
    target = Fraction(2 ** (a + 1), D)
    seed = factor_dict(D)
    seed_primes = sorted(seed)
    primes = list(sp.primerange(3, 200000))
    hits, nodes = [], 0
    t0 = time.time()

    def dfs(pidx, prod_frac, tsum, chosen, debt):
        nonlocal nodes
        nodes += 1
        if prod_frac == target:
            # final debt check
            exp = {p: e for p, e, q in chosen}
            if all(debt.get(q, 0) == exp.get(q, 0) for q in set(debt) | set(exp)):
                hits.append([q for _, _, q in chosen])
            return
        if prod_frac > target or tsum >= a + 1:
            return
        r = a + 1 - tsum
        bound, cnt, j = prod_frac, 0, pidx
        while cnt < r and j < len(primes):
            bound *= Fraction(primes[j] + 1, primes[j]); cnt += 1; j += 1
            if bound >= target: break
        if bound < target:
            return
        for i in range(pidx, len(primes)):
            p = primes[i]
            # P4: do not jump over an unchosen seed prime
            if any(sp_ > primes[i-1] if i else False for sp_ in []):
                pass
            chosen_primes = {c[0] for c in chosen}
            if any(s < p and s not in chosen_primes for s in seed_primes):
                break
            q = p; e = 1
            while q <= qmax:
                f = Fraction(q + 1, q)
                if prod_frac * f > target:
                    if q > qmax // p: break
                    q *= p; e += 1; continue
                x, t = q + 1, 0
                while x % 2 == 0: x //= 2; t += 1
                if tsum + t <= a + 1:
                    nd = dict(debt)
                    for r_, v_ in factor_dict(q + 1).items():
                        if r_ != 2:
                            nd[r_] = nd.get(r_, 0) + v_
                    exp = {c[0]: c[1] for c in chosen}; exp[p] = e
                    if all(nd.get(qq, 0) <= exp.get(qq, 0) for qq in exp if qq in nd):
                        chosen.append((p, e, q))
                        dfs(i + 1, prod_frac * f, tsum + t, chosen, nd)
                        chosen.pop()
                if q > qmax // p: break
                q *= p; e += 1

    dfs(0, Fraction(1, 1), 0, [], dict(seed))
    return hits, nodes, time.time() - t0

for a in [int(x) for x in sys.argv[1].split(",")]:
    hits, nodes, dt = search(a)
    print(f"a={a}: nodes={nodes} time={dt:.1f}s hits={hits}", flush=True)
