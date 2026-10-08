from brand import *
import math
W,H=640,360
d,sw,(cx,cy,r)=mark_parts()
# mark geometry box: x 3..21.6, y 1.8..22.4 -> center (12.3,12.1)
S=7.4  # px per unit -> mark ~150px tall
tx=W/2-12.3*S; ty=H/2-12.1*S
def frame(t=None):
    """t=None -> static. Else seconds in a 4.0s loop."""
    ax,ay=4.8,20.6; px,py=12,3.6
    L1=math.hypot(px-ax,py-ay); ex,ey=[float(v) for v in d.split('L')[-1].split()]
    L2=math.hypot(ex-px,ey-py); L=L1+L2
    draw=1.0; dot_s=1.0; ring=None; ring2=None; alpha=1.0
    def ease(x): x=max(0,min(1,x)); return 4*x*x*x if x<.5 else 1-pow(-2*x+2,3)/2
    def back(x):
        x=max(0,min(1,x)); c1=1.9; c3=c1+1; return 1+c3*pow(x-1,3)+c1*pow(x-1,2)
    if t is not None:
        draw=ease((t-0.15)/1.05)
        dot_s=0 if t<1.2 else back((t-1.2)/0.42)
        if 1.32<=t<2.3: ring=(t-1.32)/0.98
        if 2.45<=t<3.35: ring2=(t-2.45)/0.9
        if t>=3.55: alpha=1-ease((t-3.55)/0.4)
    g=f'<path d="{d}" fill="none" stroke="{INK}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="{L*draw:.3f} {L+1:.3f}"/>' if draw>0.002 else ''
    rings=''
    for rp,amp in ((ring,.55),(ring2,.32)):
        if rp is not None:
            e=1-pow(1-rp,3)
            rings+=f'<circle cx="{cx}" cy="{cy}" r="{r+e*7.5:.3f}" fill="none" stroke="{OR}" stroke-width="{0.9*(1-rp)+0.15:.3f}" opacity="{amp*(1-rp):.3f}"/>'
    dot=f'<circle cx="{cx}" cy="{cy}" r="{r*dot_s:.3f}" fill="{OR}"/>' if dot_s>0.001 else ''
    return f'''<!doctype html><meta charset=utf-8><style>*{{margin:0}}svg{{display:block}}body{{background:{CREAM}}}</style>
<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}"><rect width="{W}" height="{H}" fill="{CREAM}"/>
<g opacity="{alpha:.3f}" transform="translate({tx:.2f} {ty:.2f}) scale({S})">{rings}{g}{dot}</g></svg>'''
if __name__=='__main__':
    open('header.html','w').write(frame())
