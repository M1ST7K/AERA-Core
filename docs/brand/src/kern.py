import numpy as np, math
SW=2.9; H=0.04
def seg_pts(a,b,n=200):
    return [(a[0]+(b[0]-a[0])*t/n, a[1]+(b[1]-a[1])*t/n) for t in range(n+1)]
def poly(*p):
    out=[]
    for i in range(len(p)-1): out+=seg_pts(p[i],p[i+1])
    return out
def arc(cx,cy,r,a0,a1,n=200):
    return [(cx+r*math.cos(a0+(a1-a0)*t/n), cy+r*math.sin(a0+(a1-a0)*t/n)) for t in range(n+1)]
def cut(ax,ay,bx,by,t):
    L=math.hypot(bx-ax,by-ay); return (ax+(bx-ax)/L*t, ay+(by-ay)/L*t)
# skeletons in local coords
G={
 'A': poly((0,20),(6.5,4),(13,20)),
 'E': poly((7,4),(0,4),(0,20),(7,20))+poly((0,12),(6,12)),
 'R': poly((0,20),(0,4),(5,4))+arc(5,8,4,-math.pi/2,math.pi/2)+poly((5,12),(0,12))+poly((4.5,12),(9,20)),
 'A2': poly((0,20),(6.5,4),cut(6.5,4,13,20,10.6)),
}
ys=np.arange(4-SW/2,20+SW/2+1e-9,H)
def profile(name):
    pts=np.array(G[name]); r=SW/2
    L=np.full(len(ys),np.inf); R=np.full(len(ys),-np.inf)
    for i,y in enumerate(ys):
        dy=np.abs(pts[:,1]-y); m=dy<=r
        if m.any():
            dx=np.sqrt(r*r-dy[m]**2); L[i]=(pts[m,0]-dx).min(); R[i]=(pts[m,0]+dx).max()
    return L,R
P={k:profile(k) for k in G}
CAP_LO,CAP_HI=4,20
band=(ys>=CAP_LO)&(ys<=CAP_HI)
def area(a,b,off,depth):
    # white area between right profile of a and left profile of b shifted by off, depth-limited from each side
    Ra=P[a][1]; Lb=P[b][0]+off
    ra_edge=np.nanmax(np.where(np.isfinite(Ra),Ra,np.nan)); lb_edge=np.nanmin(np.where(np.isfinite(Lb),Lb,np.nan))
    Ra_c=np.where(np.isfinite(Ra),np.maximum(Ra,ra_edge-depth),ra_edge-depth)
    Lb_c=np.where(np.isfinite(Lb),np.minimum(Lb,lb_edge+depth),lb_edge+depth)
    g=np.clip(Lb_c-Ra_c,0,None)
    return (g[band]).sum()*H
def solve(a,b,target,depth):
    lo,hi=-5,40
    for _ in range(60):
        m=(lo+hi)/2
        if area(a,b,m,depth)<target: lo=m
        else: hi=m
    return m
def layout(G0,depth):
    # target = area of two straight stems with edge gap G0 over cap band
    target=G0*(CAP_HI-CAP_LO)
    x={'A':0}
    x['E']=x['A']+solve('A','E',target,depth)
    x['R']=x['E']+solve('E','R',target,depth)
    x['A2']=x['R']+solve('R','A2',target,depth)
    return x
def mindist(a,b,off):
    Ra=P[a][1]; Lb=P[b][0]+off; m=np.isfinite(Ra)&np.isfinite(Lb)
    return (Lb[m]-Ra[m]).min()
if __name__=='__main__':
    old={'A':0,'E':19.1,'R':32.9,'A2':45.2}
    for k in [('A','E'),('E','R'),('R','A2')]:
        print('old',k, round(area(k[0],k[1],old[k[1]]-old[k[0]],7),2), 'min gap', round(mindist(k[0],k[1],old[k[1]]-old[k[0]]),2))
    for G0 in (3.0,3.5,4.0):
        for depth in (5,7):
            x=layout(G0,depth); print(G0,depth,{k:round(v,2) for k,v in x.items()}, [round(mindist(a,b,x[b]-x[a]),2) for a,b in [('A','E'),('E','R'),('R','A2')]])
