from PIL import Image, ImageDraw

def draw_icon(size, maskable=False):
    img = Image.new("RGBA", (size, size), (0,0,0,0))
    d = ImageDraw.Draw(img)
    # background: rounded square (full-bleed for maskable so safe zone is filled)
    bg = (201, 42, 54, 255)  # MAGFest-ish red
    if maskable:
        d.rectangle([0,0,size,size], fill=bg)
    else:
        r = int(size*0.18)
        d.rounded_rectangle([0,0,size-1,size-1], radius=r, fill=bg)
    # calendar glyph in safe zone (center ~64%)
    s = size
    pad = s*0.26 if maskable else s*0.20
    x0,y0,x1,y1 = pad, pad*1.08, s-pad, s-pad*0.92
    white=(255,255,255,255)
    # body
    rr=int((x1-x0)*0.10)
    d.rounded_rectangle([x0,y0,x1,y1], radius=rr, fill=white)
    # top header band
    band_h=(y1-y0)*0.22
    d.rounded_rectangle([x0,y0,x1,y0+band_h], radius=rr, fill=(20,20,24,255))
    d.rectangle([x0,y0+band_h*0.6,x1,y0+band_h], fill=(20,20,24,255))
    # binder rings
    rw=(x1-x0)*0.08
    for fx in (0.30,0.70):
        cx=x0+(x1-x0)*fx
        d.rectangle([cx-rw/2,y0-band_h*0.25,cx+rw/2,y0+band_h*0.35], fill=(20,20,24,255))
    # grid dots
    gx0,gy0,gx1,gy1 = x0+(x1-x0)*0.16, y0+band_h*1.5, x1-(x1-x0)*0.16, y1-(y1-y0)*0.12
    cols,rows=3,2
    dot=(x1-x0)*0.11
    for ri in range(rows):
        for ci in range(cols):
            cx=gx0+(gx1-gx0)*(ci/(cols-1))
            cy=gy0+(gy1-gy0)*(ri/(rows-1))
            col=(201,42,54,255) if (ri==1 and ci==1) else (120,124,140,255)
            d.ellipse([cx-dot/2,cy-dot/2,cx+dot/2,cy+dot/2], fill=col)
    return img

for size in (192,512):
    draw_icon(size, maskable=False).save(f"icons/icon-{size}.png")
draw_icon(512, maskable=True).save("icons/icon-maskable-512.png")
draw_icon(180, maskable=False).save("icons/apple-touch-icon.png")
# favicon
draw_icon(64, maskable=False).save("icons/favicon-64.png")
print("icons written")
