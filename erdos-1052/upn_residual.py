"""Residual solver: given a, fixed prefix components and forced components,
find completions with exactly R more components (distinct primes, q<=QMAX)
using recursion + exact last-component solve (P6):
  need (q+1)/q = residual  =>  q = 1/(residual-1), must be a prime power.
Also enforces total v2 budget exactly at acceptance via product equality
(automatic) — checked explicitly."""
import sys
from fractions import Fraction
import sympy as sp

def v2(n):
    t = 0
    while n % 2 == 0: n //= 2; t += 1
    return t

def prime_power(q):
    """return (p,e) if q is a prime power p^e, else None"""
    if q < 3: return None
    f = sp.factorint(q)
    if len(f) == 1:
        (p, e), = f.items()
        return (p, e)
    return None

def solve(a, prefix, forced, R, qmax=10**7):
    target = Fraction(2 ** (a + 1), 2 ** a + 1)
    prod = Fraction(1, 1)
    used = set()
    tsum = 0
    for q in prefix + forced:
        pp = prime_power(q)
        assert pp, q
        used.add(pp[0])
        prod *= Fraction(q + 1, q)
        tsum += v2(q + 1)
    residual = target / prod
    print(f"a={a} prefix={prefix} forced={forced} residual={float(residual):.8f} "
          f"tsum={tsum} budget_left={a+1-tsum} need {R} more")
    assert residual > 1
    hits = []

    # candidate components: prime powers > smallest unused, q<=qmax, factor<residual
    def rec(res, r, last_prime, chosen, tleft):
        if r == 0:
            if res == 1:
                hits.append(list(chosen))
            return
        if r == 1:
            # exact solve: (q+1)/q = res => q = 1/(res-1)
            if res <= 1: return
            q_frac = Fraction(1, 1) / (res - 1)
            if q_frac.denominator != 1: return
            q = int(q_frac)
            if q > qmax: return
            pp = prime_power(q)
            if pp is None or pp[0] in used or pp[0] <= last_prime: return
            if v2(q + 1) != tleft: return
            chosen.append(q)
            hits.append(list(chosen))
            chosen.pop()
            return
        # iterate next component: smallest-q bound: (1+1/q)^r >= res, and (1+1/q) < res
        # q_min: factor < res => q > 1/(res-1); q_max: (1+1/q)^r >= res => q <= 1/(res^(1/r)-1)
        q_lo = int(Fraction(1, 1) / (res - 1)) + 1
        # float estimate then adjust
        import math
        q_hi = int(1.0 / (float(res) ** (1.0 / r) - 1.0)) + 2
        p = sp.nextprime(last_prime)
        while p <= q_hi:
            q, e = p, 1
            while q <= qmax:
                if q >= q_lo:
                    f = Fraction(q + 1, q)
                    if f < res:
                        t = v2(q + 1)
                        if t <= tleft - (r - 1):  # leave >=1 per remaining
                            used.add(p)
                            chosen.append(q)
                            rec(res / f, r - 1, p, chosen, tleft - t)
                            chosen.pop()
                            used.discard(p)
                if q > qmax // p: break
                q *= p; e += 1
            p = sp.nextprime(p)

    start_prime = max(prime_power(q)[0] for q in prefix) if prefix else 2
    rec(residual, R, start_prime, [], a + 1 - tsum)
    return hits

if __name__ == "__main__":
    # hot core: a=16, prefix 3,5,7,13, forced seed component 65537, need 3 more, k total = 4+1+3 = 8
    hits = solve(16, [3, 5, 7, 13], [65537], 3)
    print("hits:", hits)
    for h in hits:
        qs = sorted([3, 5, 7, 13, 65537] + h)
        m = 1
        for q in qs: m *= q
        print("candidate n =", 2 ** 16 * m, "components", qs)
