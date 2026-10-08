import math
INK='#0b0c10'; CREAM='#f2eee6'; OR='#ff805c'
# --- Mark: Λ whose right leg breaks off into a signal dot (24-unit grid)
APEX=(12,3.6); LFOOT=(4.8,20.6); RFOOT=(19.2,20.6)
def _cut(t):
    ax,ay=APEX; bx,by=RFOOT; L=math.hypot(bx-ax,by-ay)
    return ax+(bx-ax)/L*t, ay+(by-ay)/L*t
def mark_parts(small=False):
    sw=4.4 if small else 3.6
    cut=10.2 if small else 11.2
    ex,ey=_cut(cut)
    lf=(4.6,20.4) if small else LFOOT; ap=(12,3.8) if small else APEX
    d=f'M{lf[0]} {lf[1]} L{ap[0]} {ap[1]} L{ex:.2f} {ey:.2f}'
    dot=(19.3,19.9,2.9) if small else (19.2,20.2,2.4)
    return d,sw,dot
def mark_svg_inner(fg=INK, ac=OR, small=False):
    d,sw,(cx,cy,r)=mark_parts(small)
    return f'<path d="{d}" fill="none" stroke="{fg}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="{cx}" cy="{cy}" r="{r}" fill="{ac}"/>'
def mark_svg(fg=INK, ac=OR, small=False, bg=None, rx=0, size=None, pad=0):
    vb=24+2*pad; o=-pad
    back=f'<rect x="{o}" y="{o}" width="{vb}" height="{vb}" rx="{rx}" fill="{bg}"/>' if bg else ''
    wh=f' width="{size}" height="{size}"' if size else ''
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{o} {o} {vb} {vb}"{wh}>{back}{mark_svg_inner(fg,ac,small)}</svg>'
# --- Wordmark ΛERΛ. drawn from the same strokes (cap height 16, baseline 20)
def wordmark_parts():
    sw=2.9
    A1=0; E=17.91; R=31.28; A2=47.7
    ax,ay,bx,by=A2+6.5,4,A2+13,20
    L=math.hypot(bx-ax,by-ay); ex,ey=ax+(bx-ax)/L*10.6, ay+(by-ay)/L*10.6
    d=(f'M{A1} 20 L{A1+6.5} 4 L{A1+13} 20 '
       f'M{E+8.5} 4 H{E+1.5} V20 H{E+8.5} M{E+1.5} 12 H{E+7.5} '
       f'M{R+1.5} 20 V4 H{R+6.5} A4 4 0 0 1 {R+6.5} 12 H{R+1.5} M{R+6} 12 L{R+10.5} 20 '
       f'M{A2} 20 L{ax} {ay} L{ex:.2f} {ey:.2f}')
    return d,sw,(bx,by-0.2,1.9),A2+13
def wordmark_svg(fg=INK, ac=OR, height=None):
    d,sw,(cx,cy,r),w=wordmark_parts()
    x0=-sw/2-0.2; W=w+sw+0.6+r-0.0; vb=f'{x0:.2f} 2 {W:.2f} 20'
    hw=f' height="{height}" width="{height*W/20:.1f}"' if height else ''
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}"{hw}><path d="{d}" fill="none" stroke="{fg}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="{cx}" cy="{cy}" r="{r}" fill="{ac}"/></svg>'
