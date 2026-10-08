from brand import *
import math, header
W,H=640,360
d,sw,(cx,cy,r)=mark_parts()
S=header.S; tx=header.tx; ty=header.ty
P=2.4  # seconds per beat cycle
def ease_out(x): x=max(0,min(1,x)); return 1-pow(1-x,3)
def bump(t,t0,dur,amp):
    x=(t-t0)/dur
    if x<0 or x>1: return 0
    return amp*math.sin(math.pi*x)**2
def frame(t):
    t=t%P
    scale=1+bump(t,0.0,0.42,0.16)+bump(t,0.34,0.4,0.09)
    rings=''
    for t0,dur,amp in ((0.0,1.7,.5),(0.34,1.7,.3)):
        x=(t-t0)/dur
        if 0<=x<1:
            e=ease_out(x)
            rings+=f'<circle cx="{cx}" cy="{cy}" r="{r+e*8.5:.3f}" fill="none" stroke="{OR}" stroke-width="{0.85*(1-x)+0.12:.3f}" opacity="{amp*(1-x)**1.4:.3f}"/>'
    return f'''<!doctype html><meta charset=utf-8><style>*{{margin:0}}svg{{display:block}}</style>
<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}"><rect width="{W}" height="{H}" fill="{CREAM}"/>
<g transform="translate({tx:.2f} {ty:.2f}) scale({S})">{rings}<path d="{d}" fill="none" stroke="{INK}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="{cx}" cy="{cy}" r="{r*scale:.3f}" fill="{OR}"/></g></svg>'''
