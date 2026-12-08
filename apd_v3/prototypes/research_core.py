"""Generic P0 reference harness. No market data or secrets."""
from dataclasses import dataclass
from datetime import datetime
import hashlib, json, math, random

def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()

@dataclass(frozen=True)
class Hypothesis:
    strategy_version: str
    regime: str
    direction: str
    horizon: int
    family: str
    def __post_init__(self):
        if not all(isinstance(x,str) and x.strip() for x in (self.strategy_version,self.regime,self.family)):
            raise ValueError("missing identifier")
        if self.direction not in ("long","short") or type(self.horizon) is not int or not 1<=self.horizon<=20:
            raise ValueError("invalid direction or horizon")
    def fingerprint(self):
        return digest(self.__dict__)

def holm(pvalues):
    if any(not math.isfinite(p) or not 0<=p<=1 for p in pvalues):
        raise ValueError("invalid p-value")
    out=[0.0]*len(pvalues)
    running=0.0
    for rank,i in enumerate(sorted(range(len(pvalues)),key=lambda i:pvalues[i])):
        running=max(running,min(1.0,(len(pvalues)-rank)*pvalues[i]))
        out[i]=running
    return out

def evaluate_independent_blocks(block_returns, seed=42, draws=9999):
    """One-sided sign-flip test; requires independent symmetric blocks under null.
    Caller must supply predeclared nonoverlapping blocks, net of costs."""
    x=tuple(block_returns)
    if len(x)<20 or any(not math.isfinite(v) for v in x):
        raise ValueError("insufficient or invalid blocks")
    rng=random.Random(seed)
    observed=math.fsum(x)
    exceed=sum(math.fsum(v*rng.choice((-1,1)) for v in x)>=observed for _ in range(draws))
    return {"blocks":len(x),"mean":observed/len(x),"p":(1+exceed)/(1+draws)}
