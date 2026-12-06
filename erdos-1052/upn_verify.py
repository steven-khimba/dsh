"""Verify known unitary perfect numbers and sieve-search for more."""
import sympy as sp

KNOWN = [6, 60, 90, 87360, 146361946186458562560000]

def sigma_star(n):
    # multiplicative: prod (p^e + 1)
    out = 1
    for p, e in sp.factorint(n).items():
        out *= p**e + 1
    return out

for n in KNOWN:
    s = sigma_star(n)
    print(n, "sigma*=", s, "2n=", 2*n, "UPN" if s == 2*n else "FAIL", sp.factorint(n))

# sieve sigma* up to N: sigma*(prod p^e) multiplicative via spf sieve
N = 5_000_000
spf = list(range(N + 1))
for i in range(2, int(N**0.5) + 1):
    if spf[i] == i:
        for j in range(i*i, N + 1, i):
            if spf[j] == j:
                spf[j] = i
sig = [1] * (N + 1)
# build sigma* iteratively: for n, strip spf
for n in range(2, N + 1):
    p = spf[n]
    m, e = n, 0
    while m % p == 0:
        m //= p
        e += 1
    sig[n] = sig[m] * (p**e + 1)
found = [n for n in range(2, N + 1) if sig[n] == 2 * n]
print("UPNs <", N, ":", found)

# fixed-a check: for each known, a=v2, verify (2^a+1) | odd part and abundancy identity
for n in KNOWN:
    a = 0
    m = n
    while m % 2 == 0:
        m //= 2
        a += 1
    lhs = sigma_star(m) * (2**a + 1)
    print(f"n={n} a={a} odd={m} (2^a+1)|odd: {m % (2**a+1)==0} balance: {lhs == 2**(a+1)*m}")
