import numpy as np
def run(seed=42):
    rng=np.random.default_rng(seed)
    def trial(alpha):
        daily=rng.normal(size=(40,14,1))+rng.normal(size=(40,14,50))
        trades=np.lib.stride_tricks.sliding_window_view(daily,5,axis=1).sum(axis=-1)
        blocks=trades.mean(axis=(1,2))+alpha
        signs=rng.choice([-1,1],size=(1999,40))
        return (1+np.sum(signs@blocks>=blocks.sum()))/2000<.05
    return [sum(trial(a) for _ in range(500)) for a in (0,.8)]
if __name__=='__main__':
    print(run())
