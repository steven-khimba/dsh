// Fast fixed-a UPN DFS v2: precomputed candidates per prime, factor cache,
// analytic next-prime cap p <= 1/((R/P)^(1/Brem)-1) (double, safety-margined),
// plus exact tail bound, budget, seed, debt prunes. Prefix shards supported.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <string>
#include <map>
#include <unordered_map>
#include <vector>
#include <algorithm>
using namespace std;

static long long QMAX = 10000000LL;
static const int PMAX = 200000;
static vector<int> primes;
static int A;
static __int128 TNUM, TDEN;
static vector<int> seed_primes;
static vector<long long> PREFIX;
static long long nodes = 0;
static int KMIN = 0, KMAX = 1000000;

static __int128 igcd(__int128 a, __int128 b) { while (b) { __int128 t = a % b; a = b; b = t; } return a; }
static string toString(__int128 x) { if (!x) return "0"; string s; while (x) { s += char('0' + int(x % 10)); x /= 10; } reverse(s.begin(), s.end()); return s; }

struct Cand { long long q; int e, t; map<int,int> fac; }; // fac: odd part factors of q+1
static vector<vector<Cand>> cands; // per prime index
static unordered_map<long long, map<int,int>> facCache;

static map<int,int> factor_odd(long long n) {
    auto it = facCache.find(n);
    if (it != facCache.end()) return it->second;
    map<int,int> f; long long m = n;
    for (int p : primes) { if (1LL * p * p > m) break; while (m % p == 0) { f[p]++; m /= p; } if (m == 1) break; }
    if (m > 1) f[(int)m]++;
    facCache[n] = f; return f;
}

struct Choice { int p, e; long long q; };

static void dfs(int pidx, __int128 num, __int128 den, int tsum,
                vector<Choice>& chosen, map<int,int>& debt) {
    nodes++;
    if (num == TNUM && den == TDEN) {
        map<int,int> exp; for (auto& c : chosen) exp[c.p] = c.e;
        bool ok = (int)chosen.size() >= KMIN && (int)chosen.size() <= KMAX;
        for (auto& kv : debt) if (exp[kv.first] != kv.second) ok = false;
        for (auto& kv : exp) if (debt[kv.first] != kv.second) ok = false;
        if (ok) {
            __int128 m = 1; for (auto& c : chosen) m *= c.q;
            printf("HIT a=%d components:", A);
            for (auto& c : chosen) printf(" %lld", c.q);
            printf(" n=%s\n", toString(m << A).c_str()); fflush(stdout);
        }
        return;
    }
    if (num * TDEN > TNUM * den) return;
    if (tsum >= A + 1) return;
    if ((int)chosen.size() >= KMAX) return;
    if ((int)chosen.size() + (A + 1 - tsum) < KMIN) return;
    if (KMAX < 1000000) {
        // seed-reservation: unchosen seed primes need a slot and budget
        int mand = 0, mandt = 0;
        for (int s : seed_primes) {
            bool have = false;
            for (auto& c : chosen) if (c.p == s) { have = true; break; }
            if (!have) { mand++; long long qq = s; mandt += __builtin_ctzll(qq + 1); }
        }
        if ((int)chosen.size() + mand > KMAX) return;
        if (tsum + mandt > A + 1) return;
    }
    // analytic next-prime cap (valid: each future factor <= 1+1/p_next,
    // at most Brem factors) with safety margin
    int Brem = A + 1 - tsum;
    double P = (double)num / (double)den;
    double R = (double)TNUM / (double)TDEN;
    double pcapD = 1.0 / (pow(R / P, 1.0 / Brem) - 1.0);
    long long pcap = (long long)(pcapD * 1.0001) + 2;
    // exact tail bound
    {
        __int128 bn = num, bd = den; int cnt = 0; bool reached = false;
        for (int j = pidx; cnt < Brem && j < (int)primes.size(); j++, cnt++) {
            bn *= (primes[j] + 1); bd *= primes[j];
            __int128 g = igcd(bn, bd); bn /= g; bd /= g;
            if (bn * TDEN >= TNUM * bd) { reached = true; break; }
        }
        if (!reached && bn * TDEN < TNUM * bd) return;
    }
    if (KMAX < 1000000 && (int)chosen.size() + 1 == KMAX) {
        // P6: last component determined: (q+1)/q = residual = (TNUM*den)/(TDEN*num)
        __int128 rn = TNUM * den, rd = TDEN * num;
        __int128 g = igcd(rn, rd); rn /= g; rd /= g;
        // (q+1)/q = rn/rd  =>  q*(rn-rd) = rd
        if (rn > rd && rd % (rn - rd) == 0) {
            __int128 qq = rd / (rn - rd);
            if (qq <= QMAX && qq >= 3) {
                long long q = (long long)qq;
                // prime power check
                long long tmp = q; int pp = -1, ee = 0;
                for (int pr : primes) { if (1LL * pr * pr > tmp) break; if (tmp % pr == 0) { pp = pr; while (tmp % pr == 0) { tmp /= pr; ee++; } break; } }
                bool ispp = (pp > 0 && tmp == 1) || (tmp == q && [&]{ for (int pr : primes) if (pr == q) return true; return false; }());
                int prime_of = (pp > 0 && tmp == 1) ? pp : (ispp ? (int)q : -1);
                int expo = (pp > 0 && tmp == 1) ? ee : 1;
                bool usedp = false; for (auto& c : chosen) if (c.p == prime_of) usedp = true;
                int lastp = chosen.empty() ? 2 : chosen.back().p;
                if (ispp && !usedp && prime_of > lastp) {
                    int t = __builtin_ctzll(q + 1);
                    if (tsum + t == A + 1) {
                        map<int,int> nd = debt;
                        long long odd = q + 1; while ((odd & 1) == 0) odd >>= 1;
                        for (auto& kv : factor_odd(odd)) nd[kv.first] += kv.second;
                        map<int,int> exp; for (auto& c : chosen) exp[c.p] = c.e; exp[prime_of] = expo;
                        bool ok = true;
                        for (auto& kv : nd) if (exp[kv.first] != kv.second) ok = false;
                        for (auto& kv : exp) if (nd[kv.first] != kv.second) ok = false;
                        if (ok) {
                            __int128 m = q; for (auto& c : chosen) m *= c.q;
                            printf("HIT a=%d components:", A);
                            for (auto& c : chosen) printf(" %lld", c.q);
                            printf(" %lld n=%s\n", q, toString(m << A).c_str()); fflush(stdout);
                        }
                    }
                }
            }
        }
        return;
    }
    vector<int> chosen_p; for (auto& c : chosen) chosen_p.push_back(c.p);
    for (int i = pidx; i < (int)primes.size(); i++) {
        int p = primes[i];
        if (p > pcap && (int)chosen.size() >= (int)PREFIX.size()) break;
        bool jump = false;
        for (int s : seed_primes) if (s < p && !binary_search(chosen_p.begin(), chosen_p.end(), s)) { jump = true; break; }
        if (jump) break;
        for (auto& cd : cands[i]) {
            if ((int)chosen.size() < (int)PREFIX.size() && cd.q != PREFIX[chosen.size()]) continue;
            if (!PREFIX.empty() && (int)chosen.size() >= (int)PREFIX.size() && PREFIX.size() && false) {}
            __int128 nn = num * (cd.q + 1), dd = den * cd.q;
            __int128 g = igcd(nn, dd); nn /= g; dd /= g;
            if (nn * TDEN > TNUM * dd) continue;
            if (tsum + cd.t > A + 1) continue;
            map<int,int> nd = debt;
            for (auto& kv : cd.fac) nd[kv.first] += kv.second;
            map<int,int> exp; for (auto& c : chosen) exp[c.p] = c.e; exp[p] = cd.e;
            bool bad = false;
            for (auto& kv : exp) { auto itr = nd.find(kv.first); if (itr != nd.end() && itr->second > kv.second) { bad = true; break; } }
            if (bad) continue;
            chosen.push_back({p, cd.e, cd.q});
            dfs(i + 1, nn, dd, tsum + cd.t, chosen, nd);
            chosen.pop_back();
        }
    }
}

int main(int argc, char** argv) {
    if (argc < 2) { fprintf(stderr, "usage: upn_fast a[,a...] [qmax] [prefix csv]\n"); return 1; }
    if (argc > 2) QMAX = atoll(argv[2]);
    if (argc > 3 && strcmp(argv[3], "-")) { char* pp = strdup(argv[3]); for (char* t = strtok(pp, ","); t; t = strtok(nullptr, ",")) PREFIX.push_back(atoll(t)); }
    if (argc > 4) { KMIN = atoi(argv[4]); KMAX = KMIN; }
    if (argc > 5) { KMAX = atoi(argv[5]); }
    vector<bool> comp(PMAX, false);
    for (int i = 2; i < PMAX; i++) if (!comp[i]) { if (i > 2) primes.push_back(i); if (1LL * i * i < PMAX) for (int j = i * i; j < PMAX; j += i) comp[j] = true; }
    cands.assign(primes.size(), {});
    for (size_t i = 0; i < primes.size(); i++) {
        long long q = primes[i]; int e = 1;
        while (q <= QMAX) {
            Cand cd; cd.q = q; cd.e = e; cd.t = __builtin_ctzll(q + 1);
            long long odd = q + 1; while ((odd & 1) == 0) odd >>= 1;
            cd.fac = factor_odd(odd);
            cands[i].push_back(cd);
            if (q > QMAX / primes[i]) break;
            q *= primes[i]; e++;
        }
    }
    vector<int> as; char* s = strdup(argv[1]); for (char* t = strtok(s, ","); t; t = strtok(nullptr, ",")) as.push_back(atoi(t));
    for (int a : as) {
        A = a; nodes = 0;
        TNUM = (__int128)1 << (a + 1); TDEN = ((__int128)1 << a) + 1;
        __int128 g = igcd(TNUM, TDEN); TNUM /= g; TDEN /= g;
        long long rem = (long long)((( (__int128)1 << a) + 1));
        map<int,int> debt;
        for (int p : primes) { if (1LL * p * p > rem) break; while (rem % p == 0) { debt[p]++; rem /= p; } if (rem == 1) break; }
        if (rem > 1) debt[(int)rem]++;
        seed_primes.clear(); for (auto& kv : debt) seed_primes.push_back(kv.first);
        sort(seed_primes.begin(), seed_primes.end());
        vector<Choice> chosen;
        dfs(0, 1, 1, 0, chosen, debt);
        printf("DONE a=%d k=[%d,%d] nodes=%lld\n", a, KMIN, KMAX, nodes); fflush(stdout);
    }
    return 0;
}
