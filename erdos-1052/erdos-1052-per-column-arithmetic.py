import sympy as sp
from collections import Counter, defaultdict
import math, json

LIMIT=10**6
primes=list(sp.primerange(3, LIMIT+1))
components=[] # (p,e,val)
for p in primes:
    v=p*p
    e=2
    while v<=LIMIT:
        components.append((p,e,v))
        if v>LIMIT//p: break
        v*=p; e+=1
components.sort(key=lambda x:(x[2],x[0]))
print(f"components e>=2, p odd prime, p^e<={LIMIT}: {len(components)}")
print("by e:", Counter(e for _,e,_ in components))

def vp(n,r):
    c=0
    while n%r==0:
        n//=r; c+=1
    return c

incidences=[] # dict
no_prim=[]
multi_prim=[]
for p,e,val in components:
    fac=sp.factorint(val+1)
    prims=[]
    for r in fac:
        if r==2: continue
        if sp.n_order(p, r)==2*e:
            A=fac[r]
            prims.append((r,A))
            incidences.append(dict(p=p,e=e,r=int(r),A=int(A),lifted=bool(A>=2)))
    if not prims:
        no_prim.append((p,e,val,fac))
    if len(prims)>1:
        multi_prim.append((p,e,prims))

print(f"components with >=1 primitive: {len(components)-len(no_prim)}  no_prim={len(no_prim)} {no_prim[:10]}")
print(f"components with >1 primitive: {len(multi_prim)} examples {multi_prim[:10]}")
print(f"total primitive incidences: {len(incidences)}")
print("A distribution over incidences:", sorted(Counter(i['A'] for i in incidences).items()))
lifted_inc=[i for i in incidences if i['lifted']]
print(f"lifted incidences: {len(lifted_inc)} = {len(lifted_inc)/len(incidences):.4%} of incidences")
# per component classification
comp_class=Counter()
lifted_comps=[]
for p,e,val in components:
    fac=sp.factorint(val+1)
    prims=[(r,fac[r]) for r in fac if r!=2 and sp.n_order(p,r)==2*e]
    if not prims: comp_class['no_primitive']+=1
    elif any(A>=2 for _,A in prims):
        comp_class['any_lifted']+=1
        lifted_comps.append((p,e,prims))
    elif all(A>=2 for _,A in prims): comp_class['all_lifted']+=1
    else: comp_class['all_unlifted']+=1
    if prims and all(A>=2 for _,A in prims) and any(A>=2 for _,A in prims):
        pass
# recount all_lifted separately
all_lifted=[(p,e,[(r,sp.factorint(p**e+1)[r]) for r in sp.factorint(p**e+1) if r!=2 and sp.n_order(p,r)==2*e]) for p,e,_ in components]
all_lifted=[x for x in all_lifted if x[2] and all(A>=2 for _,A in x[2])]
print("component classes:", comp_class)
print(f"any_lifted components: {len(lifted_comps)} / {len(components)} = {len(lifted_comps)/len(components):.4%}")
print(f"all_prims_lifted components: {len(all_lifted)} examples {all_lifted[:20]}")
print("lifted components list (p,e,prims):", lifted_comps)
# breakdown by e
for e in sorted(set(e for _,e,_ in components)):
    comps=[c for c in components if c[1]==e]
    inc=[i for i in incidences if i['e']==e]
    lc=[c for c in lifted_comps if c[1]==e]
    print(f" e={e}: comps={len(comps)} incidences={len(inc)} A_dist={sorted(Counter(i['A'] for i in inc).items())} any_lifted_comps={len(lc)} ({len(lc)/len(comps):.2%})")
for cond,label in [(lambda e:e==2,'e=2'),(lambda e:e>=3,'e>=3'),(lambda e:e>=4,'e>=4')]:
    comps=[c for c in components if cond(c[1])]
    inc=[i for i in incidences if cond(i['e'])]
    lc=[c for c in lifted_comps if cond(c[1])]
    print(f"{label}: comps={len(comps)} inc={len(inc)} lifted_inc={sum(i['lifted'] for i in inc)} any_lifted={len(lc)} ({len(lc)/max(1,len(comps)):.4%}) A_dist={sorted(Counter(i['A'] for i in inc).items())}")
print("max A:", max(i['A'] for i in incidences))
print("lifted incidences detail:", lifted_inc)
# heuristic sum 1/r
print(f"sum 1/r over incidences = {sum(1/i['r'] for i in incidences):.4f}, expected lifted heuristic ~ that")
# e=1 comparison maybe?
# Verify order/LTE for all r|p^e+1, p^e<=1e6 (including e=1?)
def min_d(p,e,r):
    cur=p%r
    for d in range(1,2*e+1):
        if cur==r-1:
            return d
        cur=cur*p%r
    return None

fails=[]
checks=0
for p in primes:
    v=p; e=1
    while v<=LIMIT:
        fac=sp.factorint(v+1)
        for r,A in fac.items():
            if r==2: continue
            checks+=1
            d=min_d(p,e,r)
            if d is None: fails.append((p,e,r,'no d')); continue
            if e%d!=0: fails.append((p,e,r,d,'d not | e'))
            if ((e//d)%2)==0: fails.append((p,e,r,d,'e/d even'))
            # LTE
            lhs=A
            rhs=vp(p**d+1, r)+vp(e//d, r)
            if lhs!=rhs: fails.append((p,e,r,d,A,rhs,'LTE mismatch'))
        if v>LIMIT//p: break
        v*=p; e+=1
print(f"LTE/order checks (all e>=1, all odd r|p^e+1): {checks} checks, fails={len(fails)} {fails[:20]}")

# specific examples
for p,e in [(7,2),(3,2),(2,3)]:
    if p==2:
        print("p=2,e=3 excluded case: 2^3+1=9")
        continue
    fac=sp.factorint(p**e+1)
    prims=[(r,fac[r],sp.n_order(p,r)) for r in fac if r!=2]
    print(f" example p={p},e={e}: p^e+1={p**e+1} fac={fac} prims(r,A,ord)={prims}")
