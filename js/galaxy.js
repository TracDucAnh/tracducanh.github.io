/* =========================================================
   Living galaxy background — NGC 6956, built from the pixels of
   the Hubble image (NASA, ESA, D. Jones / UC Santa Cruz;
   processing G. Kober), each pixel treated as a particle.
   The earlier fully procedural version is kept in
   js/galaxy-procedural-backup.js.

   Two fixed canvases behind the page:
   1. #ph-galaxy — WebGL. images/ngc6956-particles.webp holds the
      galaxy's particles only: the sky was subtracted, everything
      outside the galaxy's body (dark sky, field stars) removed to
      black, the bright foreground stars on it painted out. Every
      other frame the shader turns these particles in the disc's
      own tilted plane (counter-clockwise, the way its trailing
      arms spin) and projects them back as Hubble saw them; the
      shape morphs a little during a turn and returns exactly
      after a full one. White-gold glints twinkle on the arms,
      over a deep blue sky of tiny twinkling stars and faint
      amber nebulosity, with a small companion galaxy above.
   2. #ph-stars — ~1500 points of light carried by a small
      incompressible Navier–Stokes fluid (Jos Stam's "stable
      fluids": semi-Lagrangian advection + pressure projection +
      viscous damping) on a coarse grid. The pointer and page
      scroll stir the fluid; slow invisible "stirrers" keep it
      alive; the turning galaxy drags the flow around it.
   3. Sweeping the mouse across the galaxy pushes it like sand:
      a push field fed only by the mouse builds a displacement
      that a spring pulls back to rest, and the shader moves each
      tiny grain by its own share of it, so the pushed part
      scatters and settles back within a few seconds.

   Cheap per frame: a texture lookup plus a few hashes per pixel,
   a coarse fluid grid (~64 cells wide) and one sprite draw per
   star. Pauses while the photo viewer is open or the tab is
   hidden; with "reduce motion" it renders one still frame.
   ========================================================= */

(function(){
	"use strict";

	var galaxyCanvas = document.getElementById("ph-galaxy");
	var starCanvas = document.getElementById("ph-stars");
	if (!galaxyCanvas || !starCanvas) return;

	var reduceMotion = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;

	var G = {
		EXT: 1.25,            // (procedural portrait only, see the backup)
		SRC: galaxyCanvas.getAttribute("data-src") || "images/ngc6956-particles.webp",
		UV_PER_RADIUS: 0.4311, // one galaxy radius in the photo, as a fraction of its width
		TILT: -0.5411,        // the oval's long axis runs 31° down to the right
		INC: 0.77,            // the disc is seen at an angle: a flattened oval
		SPIN: 0.006,          // rad/s, counter-clockwise on screen (one turn ≈ 17 min)
		BREATH: 0.06,         // how much the arms wind/unwind during a turn (rad)
		BRIGHT: parseFloat(galaxyCanvas.getAttribute("data-bright")) || 1.0,   // per page, e.g. dimmer behind text
		SEED: 3.7
	};
	var W = 0, H = 0, CX = 0, CY = 0, SCALE = 1, REGION_L = 0;
	var parallax = {x: 0, y: 0, tx: 0, ty: 0};

	// data-inset-el="#colorlib-aside" on #ph-galaxy: keep the galaxy centred
	// in the area right of that (fixed) sidebar, wherever it actually sits
	var insetSel = galaxyCanvas.getAttribute("data-inset-el");

	function layout(){
		W = window.innerWidth;
		H = window.innerHeight;
		REGION_L = 0;
		if (insetSel && W > 768){
			var el = document.querySelector(insetSel);
			if (el){
				var rc = el.getBoundingClientRect();
				if (rc.right > 0 && rc.right < W * 0.6) REGION_L = rc.right;
			}
		}
		CX = REGION_L + (W - REGION_L) * 0.5;
		CY = H * 0.5;
		// galaxy radius: leaves breathing room on desktop, fills more of a phone screen
		SCALE = (W < 700 ? 0.44 : 0.37) * Math.min(W - REGION_L, H * 1.15);
	}

	// zero when the page opens (clock starts at 20), so the galaxy first appears as in the Hubble view
	function spinAngle(t){ return (G.SPIN * (t - 20)) % (Math.PI * 2); }

	// In the homepage's "galaxy view" the galaxy glides left to make room
	// for the info panel at the bottom right
	var shift = {x: 0, tx: 0};
	function centerX(){ return CX + parallax.x + shift.x; }
	function centerY(){ return CY + parallax.y; }

	/* ---------- 1. Galaxy shaders ---------- */
	// Arms and dust lanes of NGC 6956, traced from the Hubble image as
	// [angle (rad, clockwise from +x, y down), radius (galaxy radii)] points.
	// green: the one great arm that wraps the left side and curls over the top;
	// a, b, c: the three strong dust lanes of the right half; d: the faint outer one;
	// top: ragged blue fragments along the upper rim.
	var CURVES = {
		green: [[0.216,0.072],[1.137,0.16],[1.473,0.272],[1.734,0.421],[1.98,0.557],[2.23,0.633],[2.549,0.66],[2.954,0.664],[3.377,0.717],[3.722,0.786],[3.999,0.855],[4.235,0.921],[4.456,0.974]],
		a: [[1.998,0.397],[2.446,0.278],[3.265,0.221],[4.056,0.257],[4.616,0.37],[4.902,0.489],[5.123,0.578],[5.338,0.626],[5.635,0.625],[5.976,0.608],[6.34,0.6],[6.71,0.612],[7.0,0.618]],
		b: [[4.861,0.267],[5.205,0.296],[5.651,0.299],[6.127,0.322],[6.578,0.37],[6.926,0.428],[7.239,0.497],[7.575,0.585],[7.827,0.639],[8.068,0.689]],
		c: [[5.394,0.163],[5.88,0.18],[6.494,0.204],[7.055,0.25],[7.446,0.323],[7.697,0.388]],
		d: [[5.288,0.703],[5.386,0.829],[5.525,0.868],[5.694,0.882],[5.87,0.929],[6.066,0.959],[6.233,0.975],[6.319,0.986]],
		top: [[4.456,0.974],[4.676,1.032],[4.892,1.062],[5.102,1.055]]
	};

	function curveRadius(P, t){
		if (t < P[0][0] || t > P[P.length - 1][0]) return -1;
		for (var i = 0; i < P.length - 1; i++){
			if (t <= P[i + 1][0]) return P[i][1] + (P[i + 1][1] - P[i][1]) * (t - P[i][0]) / (P[i + 1][0] - P[i][0]);
		}
		return -1;
	}

	var PRECISION = "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n";
	var VERT = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";

	// (b) every frame: turn, tilt, breathe, sparkle, over a starry sky
	var SHOW = PRECISION + [
		"uniform vec2 uRes;uniform float uPx;uniform vec2 uCenter;uniform vec2 uCenterRest;uniform float uScale;uniform float uTime;",
		"uniform float uAngle,uBreath,uBright,uReveal,uTilt,uInc,uExt;uniform sampler2D uTex;",
		"uniform sampler2D uDisp;uniform vec2 uDispUV;uniform float uDispMax;uniform float uUvK;",
		"float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}",
		// value noise (declared after hash, which it uses)
		"float vn(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);",
		" return mix(mix(hash(i),hash(i+vec2(1.,0.)),u.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),u.x),u.y);}",
		// one possible star per grid cell, placed and coloured by a hash
		"vec3 starLayer(vec2 p,float cell,float chance,float size,float bright){",
		" vec2 g=p/cell,id=floor(g),f=fract(g)-.5;",
		" float h=hash(id);if(h<1.-chance)return vec3(0.);",
		" vec2 o=(vec2(hash(id+3.1),hash(id+7.7))-.5)*.6;",
		" float d=length(f-o)*cell;",
		" float tw=.55+.45*sin(uTime*(.8+2.6*hash(id+1.3))+h*43.);",
		" float k=hash(id+5.2);",
		" vec3 c=k<.4?vec3(.62,.76,1.):k<.62?vec3(.95,.97,1.):k<.78?vec3(1.,.84,.52):vec3(1.,.52,.2);",   // ~22% orange
		" return c*(1.-smoothstep(0.,size,d))*tw*bright*(.4+.6*(h-(1.-chance))/chance);",
		"}",
		"void main(){",
		" vec2 fc=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uPx;",
		// the pointer pushes the galaxy like sand: a displacement field (from the fluid, relaxing
		// back to rest) moves each ~1.5px grain (on a grid jittered per 6px block) by its own
		// random share and sprays it sideways a little, so pushed regions scatter into loose
		// grains and then settle back
		" vec2 dsp=(texture2D(uDisp,fc*uDispUV).xy*255.-127.5)/127.5*uDispMax;",
		" vec2 jc=floor(fc/6.),gid=floor((fc+(vec2(hash(jc+vec2(0.,3.1)),hash(jc+vec2(5.7,0.)))-.5)*3.)/1.5);",
		" float gr=hash(gid+7.3),gs=hash(gid+vec2(1.7,9.1))-.5;",
		" vec2 fcg=fc-dsp*(.45+1.1*gr)+vec2(dsp.y,-dsp.x)*gs*1.2;",
		" vec2 d=(fcg-uCenter)/uScale;",
		" float ct=cos(uTilt),sn=sin(uTilt);",
		" vec2 q=vec2(ct*d.x-sn*d.y,sn*d.x+ct*d.y);q.y/=uInc;",
		" float r=length(q);",
		// the shape morphs as it turns: inner and outer disc twist out of step (the arms
		// wind and unwind) and the disc stretches a little. Every term is a function of
		// the spin angle, so after one full turn the galaxy is exactly its first shape.
		" float a=uAngle+uBreath*sin(uAngle)*((1.-smoothstep(0.,.9,r))-1.2*smoothstep(.3,1.1,r));",
		" float c=cos(a),s=sin(a);",
		" vec2 p=vec2(c*q.x-s*q.y,s*q.x+c*q.y);",
		" float sq=.045*sin(2.*uAngle);",
		" p*=vec2(1.+sq,1.-sq);",
		// back into the photo's own tilted frame: the disc turns in its plane and is then
		// seen exactly as Hubble saw it (at angle 0 this is the photo itself)
		" vec2 pp=vec2(p.x,p.y*uInc),dph=vec2(ct*pp.x+sn*pp.y,-sn*pp.x+ct*pp.y);",
		" vec3 g=texture2D(uTex,.5+dph*uUvK).rgb;",
		// grade: a little more colour and contrast so the deep blues stay rich over the sky
		" float g0=dot(g,vec3(.3,.5,.2));",
		" g=pow(clamp(mix(vec3(g0),g,1.18),0.,1.),vec3(1.06));",
		// deepen the blues only where the galaxy is already blue (young arms, star clouds) and
		// not near-white: richer, deeper ultramarine; the warm core and the dust keep their colour
		" float lg=dot(g,vec3(.3,.5,.2)),bl=smoothstep(.05,.16,g.b-max(g.r,g.g*.92))*(1.-smoothstep(.55,.8,lg));",
		" g=mix(g,pow(g,vec3(1.15))*vec3(.86,.97,1.2),bl);",
		// a blue glow around the galaxy: its own light, blurred through the mipmaps, shown only
		// where the galaxy itself is faint (the rim and the space just beyond it)
		" vec2 guv=.5+dph*uUvK;",
		" float hl=dot(texture2D(uTex,guv,4.).rgb,vec3(.3,.5,.2))*.6+dot(texture2D(uTex,guv,6.5).rgb,vec3(.3,.5,.2))*1.1;",
		" vec3 halo=vec3(.12,.26,.9)*hl*.45*(1.-smoothstep(.04,.3,lg));",
		" float m=uReveal;",
		" float lum=dot(g,vec3(.3,.5,.2));",
		// white-gold glints riding on the bright parts of the arms (they turn with the galaxy)
		" vec3 glint=starLayer(p*uScale+500.,5.,.16,1.3,1.2)*smoothstep(.25,.6,lum);",
		" vec2 pn=fc+(uCenter-uCenterRest)*.35;",
		" vec3 sky=vec3(.008,.012,.03)+starLayer(fc,7.,.07,1.5,.55)+starLayer(pn+31.,13.,.09,2.,.8)+starLayer(pn+77.,29.,.1,2.8,1.);",
		// faint far-off amber nebulosity: orange accents in the deep blue space
		" float neb=vn(fc/260.+3.7)*.65+vn(fc/110.+9.1)*.35;",
		" sky+=vec3(.085,.036,.01)*smoothstep(.55,.9,neb);",
		// a small companion galaxy above and to the right, orange-brown with a dust lane and a
		// faint blue tail, as in the Hubble view; it stays put while the big one turns
		" vec2 cd=(fcg-uCenter-vec2(.32,-.98)*uScale)/(uScale*.06);",
		" float ccr=length(cd*vec2(1.,1.25));",
		" float comp=exp(-ccr*ccr*1.2)*.9+exp(-ccr*2.5)*.35;",
		" float clane=exp(-pow((cd.y+cd.x*.4)*3.,2.))*(1.-smoothstep(0.,1.6,ccr));",
		" float ctail=exp(-length((cd-vec2(.15,1.8))*vec2(1.6,.9))*1.4)*.14*smoothstep(-.3,1.5,cd.y);",
		" vec3 compC=(vec3(1.,.78,.5)*comp*(1.-clane*.65)+vec3(.5,.62,1.)*ctail)*uReveal;",
		" vec3 gal=clamp((g*uBright+glint+halo)*m+compC,0.,1.);",
		// screen blend: the galaxy's light adds onto the deep blue sky
		" vec3 col=1.-(1.-clamp(sky,0.,1.))*(1.-gal);",
		" col+=(hash(gl_FragCoord.xy+fract(uTime))-.5)/255.;",
		" gl_FragColor=vec4(col,1.);",
		"}"
	].join("\n");

	var gl = null, showProg = null, U = {}, tex = null;
	var galaxyReady = false, revealAt = -1;
	var GL_SCALE = 1;      // css-pixel resolution; the per-pixel work is light now

	function compile(type, src){
		var sh = gl.createShader(type);
		gl.shaderSource(sh, src);
		gl.compileShader(sh);
		if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return sh;
		if (window.console) console.warn("galaxy shader:", gl.getShaderInfoLog(sh));
		return null;
	}
	function program(fragSrc){
		var vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, fragSrc);
		if (!vs || !fs) return null;
		var p = gl.createProgram();
		gl.attachShader(p, vs);
		gl.attachShader(p, fs);
		gl.bindAttribLocation(p, 0, "a");
		gl.linkProgram(p);
		if (!gl.getProgramParameter(p, gl.LINK_STATUS)){
			if (window.console) console.warn("galaxy program:", gl.getProgramInfoLog(p));
			return null;
		}
		return p;
	}

	function initGL(){
		try {
			gl = galaxyCanvas.getContext("webgl", {alpha: false, antialias: false, depth: false, powerPreference: "low-power"});
		} catch (e){ gl = null; }
		if (!gl) return false;
		showProg = program(SHOW);
		if (!showProg){ gl = null; return false; }
		var buf = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buf);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.useProgram(showProg);
		["uRes", "uPx", "uCenter", "uCenterRest", "uScale", "uTime", "uAngle", "uBreath", "uBright", "uReveal", "uTilt", "uInc", "uExt", "uTex", "uDisp", "uDispUV", "uDispMax", "uUvK"]
			.forEach(function(n){ U[n] = gl.getUniformLocation(showProg, n); });
		gl.uniform1i(U.uTex, 0);
		gl.uniform1i(U.uDisp, 1);
		dispTex = gl.createTexture();
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, dispTex);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.activeTexture(gl.TEXTURE0);
		return true;
	}

	// The galaxy's particles: every pixel of the Hubble image of NGC 6956 is a particle.
	// Offline, the background sky was subtracted, everything outside the galaxy's body
	// (field stars, the dark sky) was removed to black, and the bright foreground stars
	// that sit on it were painted out, so only the galaxy's own light remains. 1024² is a
	// power of two, so it gets mipmaps and does not shimmer as it turns.
	function loadGalaxy(done){
		var img = new Image();
		img.onload = function(){
			tex = gl.createTexture();
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, tex);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			gl.generateMipmap(gl.TEXTURE_2D);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
			done(true);
		};
		img.onerror = function(){
			if (window.console) console.warn("galaxy: could not load", G.SRC);
			done(false);
		};
		img.src = G.SRC;
	}



	function sizeGalaxy(){
		var px = Math.min(window.devicePixelRatio || 1, 1) * GL_SCALE;
		// keep the pixel count modest on very large screens
		var maxPixels = 1600000;
		if (W * H * px * px > maxPixels) px = Math.sqrt(maxPixels / (W * H));
		galaxyCanvas.width = Math.max(1, Math.round(W * px));
		galaxyCanvas.height = Math.max(1, Math.round(H * px));
		galaxyCanvas._px = px;
		if (gl) gl.viewport(0, 0, galaxyCanvas.width, galaxyCanvas.height);
	}

	function revealAmount(t){
		if (!galaxyReady) return 0;
		if (reduceMotion) return 1;
		var k = Math.min(1, Math.max(0, (t - revealAt) / 2.2));
		return k * k * (3 - 2 * k);
	}

	function drawGalaxy(t){
		gl.uniform2f(U.uRes, galaxyCanvas.width, galaxyCanvas.height);
		gl.uniform1f(U.uPx, galaxyCanvas._px);
		gl.uniform2f(U.uCenter, centerX(), centerY());
		gl.uniform2f(U.uCenterRest, CX, CY);
		gl.uniform1f(U.uScale, SCALE);
		gl.uniform1f(U.uTime, t);
		gl.uniform1f(U.uAngle, spinAngle(t));
		gl.uniform1f(U.uBreath, reduceMotion ? 0 : G.BREATH);
		gl.uniform1f(U.uBright, G.BRIGHT);
		gl.uniform1f(U.uReveal, revealAmount(t));
		gl.uniform1f(U.uTilt, G.TILT);
		gl.uniform1f(U.uInc, G.INC);
		gl.uniform1f(U.uExt, G.EXT);
		gl.uniform1f(U.uUvK, G.UV_PER_RADIUS);
		uploadDisp();
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	// Without WebGL: a soft still glow in the same place
	function drawGalaxyFallback(){
		var ctx = galaxyCanvas.getContext("2d");
		if (!ctx) return;
		galaxyCanvas.width = W; galaxyCanvas.height = H;
		ctx.fillStyle = "#04060f";
		ctx.fillRect(0, 0, W, H);
		ctx.save();
		ctx.translate(CX, CY);
		ctx.rotate(-G.TILT);
		ctx.scale(1, G.INC);
		var g = ctx.createRadialGradient(0, 0, 0, 0, 0, SCALE);
		g.addColorStop(0, "rgba(255,238,200,0.6)");
		g.addColorStop(0.12, "rgba(150,180,255,0.26)");
		g.addColorStop(0.6, "rgba(70,110,230,0.1)");
		g.addColorStop(1, "rgba(0,0,0,0)");
		ctx.fillStyle = g;
		ctx.beginPath();
		ctx.arc(0, 0, SCALE, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();
	}

	/* ---------- 2. Fluid (stable fluids on a coarse grid) ---------- */
	var NX = 64, NY = 36, CELL = 1;       // CELL = css px per cell
	var u, v, u0, v0, pr, dv;

	function IX(i, j){ return i + (NX + 2) * j; }

	function sizeFluid(){
		NX = W < 700 ? 40 : 64;
		CELL = W / NX;
		NY = Math.max(12, Math.min(96, Math.ceil(H / CELL)));
		var n = (NX + 2) * (NY + 2);
		u = new Float32Array(n); v = new Float32Array(n);
		u0 = new Float32Array(n); v0 = new Float32Array(n);
		pr = new Float32Array(n); dv = new Float32Array(n);
		dispX = new Float32Array(NX * NY); dispY = new Float32Array(NX * NY);
		pushX = new Float32Array(NX * NY); pushY = new Float32Array(NX * NY);
		dispBytes = new Uint8Array(NX * NY * 4);
		dispDirty = true;
	}

	// Walls: velocity normal to the border is zero (b = 1 for u, 2 for v)
	function bound(b, x){
		var i, j;
		for (i = 1; i <= NX; i++){
			x[IX(i, 0)] = b === 2 ? -x[IX(i, 1)] : x[IX(i, 1)];
			x[IX(i, NY + 1)] = b === 2 ? -x[IX(i, NY)] : x[IX(i, NY)];
		}
		for (j = 1; j <= NY; j++){
			x[IX(0, j)] = b === 1 ? -x[IX(1, j)] : x[IX(1, j)];
			x[IX(NX + 1, j)] = b === 1 ? -x[IX(NX, j)] : x[IX(NX, j)];
		}
		x[IX(0, 0)] = 0.5 * (x[IX(1, 0)] + x[IX(0, 1)]);
		x[IX(0, NY + 1)] = 0.5 * (x[IX(1, NY + 1)] + x[IX(0, NY)]);
		x[IX(NX + 1, 0)] = 0.5 * (x[IX(NX, 0)] + x[IX(NX + 1, 1)]);
		x[IX(NX + 1, NY + 1)] = 0.5 * (x[IX(NX, NY + 1)] + x[IX(NX + 1, NY)]);
	}

	// Semi-Lagrangian advection: trace each cell back along the flow
	function advect(b, d, d0, uu, vv, dt){
		for (var j = 1; j <= NY; j++){
			for (var i = 1; i <= NX; i++){
				var x = i - dt * uu[IX(i, j)], y = j - dt * vv[IX(i, j)];
				if (x < 0.5) x = 0.5; else if (x > NX + 0.5) x = NX + 0.5;
				if (y < 0.5) y = 0.5; else if (y > NY + 0.5) y = NY + 0.5;
				var i0 = x | 0, j0 = y | 0, s1 = x - i0, t1 = y - j0;
				d[IX(i, j)] = (1 - s1) * ((1 - t1) * d0[IX(i0, j0)] + t1 * d0[IX(i0, j0 + 1)]) +
					s1 * ((1 - t1) * d0[IX(i0 + 1, j0)] + t1 * d0[IX(i0 + 1, j0 + 1)]);
			}
		}
		bound(b, d);
	}

	// Pressure projection: removes divergence so the flow stays incompressible
	function project(){
		var i, j, k;
		for (j = 1; j <= NY; j++){
			for (i = 1; i <= NX; i++){
				dv[IX(i, j)] = -0.5 * (u[IX(i + 1, j)] - u[IX(i - 1, j)] + v[IX(i, j + 1)] - v[IX(i, j - 1)]);
				pr[IX(i, j)] = 0;
			}
		}
		bound(0, dv); bound(0, pr);
		for (k = 0; k < 14; k++){
			for (j = 1; j <= NY; j++){
				for (i = 1; i <= NX; i++){
					pr[IX(i, j)] = (dv[IX(i, j)] + pr[IX(i - 1, j)] + pr[IX(i + 1, j)] + pr[IX(i, j - 1)] + pr[IX(i, j + 1)]) * 0.25;
				}
			}
			bound(0, pr);
		}
		for (j = 1; j <= NY; j++){
			for (i = 1; i <= NX; i++){
				u[IX(i, j)] -= 0.5 * (pr[IX(i + 1, j)] - pr[IX(i - 1, j)]);
				v[IX(i, j)] -= 0.5 * (pr[IX(i, j + 1)] - pr[IX(i, j - 1)]);
			}
		}
		bound(1, u); bound(2, v);
	}

	// Push the fluid at (x, y) css px with velocity (fx, fy) css px/s
	function splat(x, y, fx, fy, radiusCells){
		var ci = x / CELL + 0.5, cj = y / CELL + 0.5;
		var rad = radiusCells, r2 = rad * rad;
		var i0 = Math.max(1, Math.floor(ci - rad)), i1 = Math.min(NX, Math.ceil(ci + rad));
		var j0 = Math.max(1, Math.floor(cj - rad)), j1 = Math.min(NY, Math.ceil(cj + rad));
		for (var j = j0; j <= j1; j++){
			for (var i = i0; i <= i1; i++){
				var dx = i - ci, dy = j - cj, d2 = dx * dx + dy * dy;
				if (d2 > r2) continue;
				var w = Math.exp(-d2 / (r2 * 0.35));
				u[IX(i, j)] += fx / CELL * w;
				v[IX(i, j)] += fy / CELL * w;
			}
		}
	}

	var VISCOSITY = 0.6;   // per second: how quickly stirred motion calms down

	/* ---------- Pushing the galaxy like sand ----------
	   Only a deliberate pointer sweep pushes the galaxy: the pointer feeds its own
	   small "push" velocity grid (never the scroll breeze, the ambient stirrers or
	   the galaxy's own swirl). Every cell keeps how far the galaxy has been pushed
	   there; a spring pulls it back to rest, so the galaxy recovers within a couple
	   of seconds and keeps turning. */
	var dispX, dispY, dispBytes, dispTex = null, dispDirty = false, pushX, pushY;
	var DISP_RECOVER = 1.7;    // per second: the galaxy settles back within ~2 s
	var PUSH_FADE = 6;         // per second: how quickly a sweep's push dies out
	function dispMax(){ return SCALE * 0.35; }

	// Push the galaxy at (x, y) css px with velocity (fx, fy) css px/s
	function pushSplat(x, y, fx, fy, radiusCells){
		if (!pushX) return;
		var ci = x / CELL + 0.5, cj = y / CELL + 0.5, r2 = radiusCells * radiusCells;
		var i0 = Math.max(1, Math.floor(ci - radiusCells)), i1 = Math.min(NX, Math.ceil(ci + radiusCells));
		var j0 = Math.max(1, Math.floor(cj - radiusCells)), j1 = Math.min(NY, Math.ceil(cj + radiusCells));
		for (var j = j0; j <= j1; j++){
			for (var i = i0; i <= i1; i++){
				var dx = i - ci, dy = j - cj, d2 = dx * dx + dy * dy;
				if (d2 > r2) continue;
				var w = Math.exp(-d2 / (r2 * 0.35)), k = (i - 1) + NX * (j - 1);
				pushX[k] += fx * w;
				pushY[k] += fy * w;
			}
		}
	}

	function stepDisp(dt){
		var relax = Math.exp(-DISP_RECOVER * dt), fade = Math.exp(-PUSH_FADE * dt), max = dispMax(), any = false;
		for (var j = 0; j < NY; j++){
			for (var i = 0; i < NX; i++){
				var k = i + NX * j;
				var x = (dispX[k] + pushX[k] * dt) * relax;
				var y = (dispY[k] + pushY[k] * dt) * relax;
				pushX[k] *= fade; pushY[k] *= fade;
				var len = Math.sqrt(x * x + y * y);
				if (len > max){ x *= max / len; y *= max / len; }
				dispX[k] = x; dispY[k] = y;
				if (len > 0.3) any = true;
			}
		}
		dispDirty = dispDirty || any;
	}

	function uploadDisp(){
		if (!dispTex || !dispX) return;
		if (dispDirty){
			var max = dispMax();
			for (var k = 0; k < NX * NY; k++){
				dispBytes[k * 4] = Math.max(0, Math.min(255, Math.round(127.5 + dispX[k] / max * 127.5)));
				dispBytes[k * 4 + 1] = Math.max(0, Math.min(255, Math.round(127.5 + dispY[k] / max * 127.5)));
			}
			gl.activeTexture(gl.TEXTURE1);
			gl.bindTexture(gl.TEXTURE_2D, dispTex);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, NX, NY, 0, gl.RGBA, gl.UNSIGNED_BYTE, dispBytes);
			gl.activeTexture(gl.TEXTURE0);
			dispDirty = false;
		}
		gl.uniform1i(U.uDisp, 1);
		gl.uniform2f(U.uDispUV, 1 / (NX * CELL), 1 / (NY * CELL));
		gl.uniform1f(U.uDispMax, dispMax());
	}

	function stepFluid(dt){
		var t;
		t = u0; u0 = u; u = t;
		t = v0; v0 = v; v = t;
		advect(1, u, u0, u0, v0, dt);
		advect(2, v, v0, u0, v0, dt);
		var damp = Math.exp(-VISCOSITY * dt);
		for (var k = 0; k < u.length; k++){ u[k] *= damp; v[k] *= damp; }
		swirl(dt);
		project();
	}

	// The turning galaxy drags the fluid around it (like a spinning disc in a viscous
	// fluid): inside the disc the flow is nudged toward a counter-clockwise rotation,
	// and the pull fades away outside it, so nearby stars are slowly carried along.
	var SWIRL_GAIN = 2.5;     // flow speed relative to the disc's own rim speed
	var SWIRL_COUPLE = 0.8;   // per second: how strongly the flow is pulled into step
	function swirl(dt){
		var cx = centerX(), cy = centerY(), R = SCALE * 1.05, k = SWIRL_COUPLE * dt;
		for (var j = 1; j <= NY; j++){
			for (var i = 1; i <= NX; i++){
				var dx = (i - 0.5) * CELL - cx, dy = (j - 0.5) * CELL - cy;
				var r = Math.sqrt(dx * dx + dy * dy);
				if (r < 1) continue;
				var reach = r < R ? 1 : Math.exp(-(r - R) / (R * 0.9));
				if (reach < 0.02) continue;
				var tx = dy / r, ty = -dx / r;                   // counter-clockwise on screen (y down)
				var target = G.SPIN * Math.min(r, R) * SWIRL_GAIN * reach / CELL;   // cells/s
				var f = IX(i, j), along = u[f] * tx + v[f] * ty;
				var dv = (target - along) * k * reach;
				u[f] += dv * tx;
				v[f] += dv * ty;
			}
		}
	}

	// Fluid velocity at a css-px point, in css px/s (bilinear)
	function sampleFluid(x, y, out){
		var gx = x / CELL + 0.5, gy = y / CELL + 0.5;
		if (gx < 0.5) gx = 0.5; else if (gx > NX + 0.5) gx = NX + 0.5;
		if (gy < 0.5) gy = 0.5; else if (gy > NY + 0.5) gy = NY + 0.5;
		var i0 = gx | 0, j0 = gy | 0, s1 = gx - i0, t1 = gy - j0;
		var a = IX(i0, j0), b = IX(i0 + 1, j0), c = IX(i0, j0 + 1), d = IX(i0 + 1, j0 + 1);
		out.x = ((1 - s1) * ((1 - t1) * u[a] + t1 * u[c]) + s1 * ((1 - t1) * u[b] + t1 * u[d])) * CELL;
		out.y = ((1 - s1) * ((1 - t1) * v[a] + t1 * v[c]) + s1 * ((1 - t1) * v[b] + t1 * v[d])) * CELL;
	}

	// Slow invisible stirrers on Lissajous paths keep the fluid alive.
	// force = acceleration in css px/s² applied around each stirrer.
	var stirrers = [
		{ax: 0.38, ay: 0.30, fx: 0.031, fy: 0.023, p: 0.0, force: 42},
		{ax: 0.30, ay: 0.36, fx: 0.019, fy: 0.037, p: 2.1, force: 36},
		{ax: 0.42, ay: 0.28, fx: 0.027, fy: 0.017, p: 4.4, force: 30}
	];
	function stir(t, dt){
		stirrers.forEach(function(s){
			var x = W * (0.5 + s.ax * Math.sin(t * s.fx * 6.283 + s.p));
			var y = H * (0.5 + s.ay * Math.sin(t * s.fy * 6.283 + s.p * 1.7));
			var dx = W * s.ax * s.fx * 6.283 * Math.cos(t * s.fx * 6.283 + s.p);
			var dy = H * s.ay * s.fy * 6.283 * 1.0 * Math.cos(t * s.fy * 6.283 + s.p * 1.7);
			var len = Math.sqrt(dx * dx + dy * dy) || 1;
			splat(x, y, dx / len * s.force * dt, dy / len * s.force * dt, 5);
		});
	}

	/* ---------- 3. Stars ---------- */
	var sctx = starCanvas.getContext("2d");
	var SDPR = 1;
	var stars = [];
	var sprites = {};

	// Pre-rendered glow dots (one per colour), plus a bright star with
	// diffraction spikes like the ones in telescope images
	function makeSprite(rgb, size, spikes){
		var c = document.createElement("canvas");
		c.width = c.height = size;
		var x = c.getContext("2d"), h = size / 2;
		var g = x.createRadialGradient(h, h, 0, h, h, h);
		g.addColorStop(0, "rgba(255,255,255,1)");
		g.addColorStop(0.18, "rgba(" + rgb + ",0.9)");
		g.addColorStop(0.45, "rgba(" + rgb + ",0.18)");
		g.addColorStop(1, "rgba(" + rgb + ",0)");
		x.fillStyle = g;
		x.fillRect(0, 0, size, size);
		if (spikes){
			x.globalCompositeOperation = "lighter";
			[[0, 1], [Math.PI / 2, 1], [Math.PI / 4, 0.35], [-Math.PI / 4, 0.35]].forEach(function(sp){
				x.save();
				x.translate(h, h);
				x.rotate(sp[0]);
				var lg = x.createLinearGradient(-h, 0, h, 0);
				lg.addColorStop(0, "rgba(" + rgb + ",0)");
				lg.addColorStop(0.5, "rgba(255,255,255," + (0.9 * sp[1]) + ")");
				lg.addColorStop(1, "rgba(" + rgb + ",0)");
				x.fillStyle = lg;
				x.fillRect(-h, -0.6, size, 1.2);
				x.restore();
			});
		}
		return c;
	}

	function buildSprites(){
		sprites.blue = makeSprite("120,165,255", 32);
		sprites.white = makeSprite("238,242,255", 32);
		sprites.gold = makeSprite("255,214,140", 32);
		sprites.orange = makeSprite("255,128,60", 32);
		sprites.spikeWhite = makeSprite("210,225,255", 96, true);
		sprites.spikeGold = makeSprite("255,222,160", 96, true);
	}

	function rand(a, b){ return a + Math.random() * (b - a); }

	// Galaxy-frame point (face-on, in galaxy radii) -> screen, at the current
	// spin: the exact inverse of the shader's screen -> texture mapping
	function galaxyToScreen(px, py, out){
		var a = spinAngle(clock), c = Math.cos(a), s = Math.sin(a);
		var qx = c * px + s * py, qy = (-s * px + c * py) * G.INC;
		var ct = Math.cos(G.TILT), st = Math.sin(G.TILT);
		out.x = centerX() + (ct * qx + st * qy) * SCALE;
		out.y = centerY() + (-st * qx + ct * qy) * SCALE;
	}

	// A point on one of the traced arms, just outside its dust lane
	var ARM_PICK = [["green", 0.42], ["a", 0.2], ["b", 0.15], ["c", 0.08], ["d", 0.1], ["top", 0.05]];
	function pointOnArm(s){
		var u = Math.random(), k = 0;
		while (k < ARM_PICK.length - 1 && (u -= ARM_PICK[k][1]) > 0) k++;
		var P = CURVES[ARM_PICK[k][0]];
		var t = P[0][0] + (P[P.length - 1][0] - P[0][0]) * rand(0.06, 0.94);
		var r = curveRadius(P, t) + (ARM_PICK[k][0] === "green" ? rand(-0.04, 0.05) : rand(0.01, 0.06));
		s.gx = r * Math.cos(t);
		s.gy = r * Math.sin(t);
	}

	function makeStars(){
		stars = [];
		var count = Math.round(Math.max(600, Math.min(1600, W * H / 850)));
		var members = Math.round(count * 0.3);
		for (var n = 0; n < count; n++){
			var s = {x: 0, y: 0, member: n < members, tw: rand(0, 6.283), twf: rand(0.4, 1.6)};
			var pick = Math.random();
			if (s.member){
				// small stars sprinkled along the arms; they turn with the galaxy.
				// ox/oy: how far the fluid has pushed them off their place
				pointOnArm(s);
				s.ox = 0; s.oy = 0;
				s.sprite = pick < 0.55 ? "blue" : pick < 0.8 ? "white" : "gold";
				s.size = rand(0.9, 2.4);
				s.alpha = rand(0.35, 0.8);
			} else {
				s.x = rand(0, W); s.y = rand(0, H);
				s.sprite = pick < 0.36 ? "blue" : pick < 0.58 ? "white" : pick < 0.76 ? "gold" : "orange";   // ~24% orange
				s.size = rand(1, 3.2);
				s.alpha = rand(0.25, 0.8);
			}
			stars.push(s);
		}
		// white and gold stars sparkle (deeper, quicker twinkle); blue ones glow steadily
		stars.forEach(function(st){
			var sparkly = st.sprite !== "blue";
			st.amp = sparkly ? rand(0.45, 0.8) : 0.25;
			if (sparkly) st.twf = rand(1.2, 3.4);
		});
		// bright foreground stars in front of the galaxy's left half, as in the Hubble
		// view; they follow the galaxy's centre but do not turn with it
		// (positions 1–4 of the Hubble view, in galaxy radii from the core: 3 is the brightest)
		[[-0.662, -0.685, 28], [-0.685, -0.534, 20], [-0.385, -0.338, 46], [-1.111, -0.08, 26]].forEach(function(f){
			stars.push({
				anchor: true, ax: f[0], ay: f[1], ox: 0, oy: 0, x: 0, y: 0, member: false,
				sprite: "spikeWhite", size: f[2] * (W < 700 ? 0.6 : 1), alpha: 0.95,
				tw: rand(0, 6.283), twf: rand(0.3, 0.6), amp: 0.2
			});
		});
		// a few more bright stars scattered across the sky, kept off the galaxy
		var bright = W < 700 ? 3 : 6;
		for (var b = 0; b < bright; b++){
			var bx, by, tries = 0;
			do {
				bx = rand(0.04, 0.96) * W; by = rand(0.06, 0.94) * H;
			} while (++tries < 20 && Math.hypot(bx - CX, by - CY) < SCALE * 1.15);
			stars.push({
				x: bx, y: by, member: false,
				sprite: Math.random() < 0.55 ? "spikeWhite" : "spikeGold",
				size: rand(16, 30), alpha: rand(0.55, 0.9), tw: rand(0, 6.283), twf: rand(0.3, 0.7), amp: 0.35
			});
		}
	}

	function sizeStars(){
		SDPR = Math.min(window.devicePixelRatio || 1, 1.5);
		starCanvas.width = Math.round(W * SDPR);
		starCanvas.height = Math.round(H * SDPR);
	}

	var fluidVel = {x: 0, y: 0}, home = {x: 0, y: 0};

	function moveStars(dt){
		var settle = Math.exp(-0.35 * dt);   // pushed galaxy stars drift back to their arm
		for (var n = 0; n < stars.length; n++){
			var s = stars[n];
			sampleFluid(s.x, s.y, fluidVel);
			if (s.anchor){
				s.ox = (s.ox + fluidVel.x * dt) * settle;
				s.oy = (s.oy + fluidVel.y * dt) * settle;
				s.x = centerX() + s.ax * SCALE + s.ox;
				s.y = centerY() + s.ay * SCALE + s.oy;
				continue;
			}
			if (s.member){
				s.ox = (s.ox + fluidVel.x * dt) * settle;
				s.oy = (s.oy + fluidVel.y * dt) * settle;
				galaxyToScreen(s.gx, s.gy, home);
				s.x = home.x + s.ox;
				s.y = home.y + s.oy;
				continue;
			}
			s.x += fluidVel.x * dt;
			s.y += fluidVel.y * dt;
			// wrap around the screen edges
			if (s.x < -20) s.x += W + 40; else if (s.x > W + 20) s.x -= W + 40;
			if (s.y < -20) s.y += H + 40; else if (s.y > H + 20) s.y -= H + 40;
		}
	}

	function drawStars(t){
		sctx.setTransform(SDPR, 0, 0, SDPR, 0, 0);
		sctx.clearRect(0, 0, W, H);
		sctx.globalCompositeOperation = "lighter";
		for (var n = 0; n < stars.length; n++){
			var s = stars[n];
			var a = s.alpha * (1 - s.amp * (0.5 + 0.5 * Math.sin(t * s.twf + s.tw)));
			sctx.globalAlpha = a;
			var z = s.size * 2.2;
			sctx.drawImage(sprites[s.sprite], s.x - z / 2, s.y - z / 2, z, z);
		}
		sctx.globalAlpha = 1;
		sctx.globalCompositeOperation = "source-over";
	}

	/* ---------- Interaction ---------- */
	var pointer = {x: 0, y: 0, has: false};
	var PUSH_GAIN = 9;         // how hard a mouse sweep pushes the galaxy
	window.addEventListener("pointermove", function(e){
		if (pointer.has){
			var dx = e.clientX - pointer.x, dy = e.clientY - pointer.y;
			// a moving pointer drags the fluid along (capped so flicks stay gentle)
			var len = Math.sqrt(dx * dx + dy * dy);
			if (len > 0){
				var k = Math.min(len, 40) / len * 3;
				splat(e.clientX, e.clientY, dx * k, dy * k, 3.5);
				if (e.pointerType === "mouse" || e.pointerType === "pen"){
					var kp = Math.min(len, 40) / len * PUSH_GAIN;
					pushSplat(e.clientX, e.clientY, dx * kp, dy * kp, 3.5);
				}
			}
		}
		pointer.x = e.clientX; pointer.y = e.clientY; pointer.has = true;
		// the galaxy leans a few pixels toward the pointer
		parallax.tx = (e.clientX / W - 0.5) * -14;
		parallax.ty = (e.clientY / H - 0.5) * -10;
	}, {passive: true});
	window.addEventListener("pointerleave", function(){ pointer.has = false; }, {passive: true});

	var lastScroll = window.scrollY;
	window.addEventListener("scroll", function(){
		var dy = window.scrollY - lastScroll;
		lastScroll = window.scrollY;
		if (!u || !dy) return;
		// scrolling sends a soft vertical breeze through the stars
		var f = Math.max(-20, Math.min(20, -dy * 0.8));
		splat(W * 0.25, H * 0.5, 0, f, 7);
		splat(W * 0.75, H * 0.5, 0, f, 7);
	}, {passive: true});

	/* ---------- Loop ---------- */
	var clock = 0, last = 0, frame = 0;

	function paused(){
		// the photo viewer blurs everything behind it; no need to animate under it
		return document.body.classList.contains("ph-locked");
	}

	function tick(now){
		requestAnimationFrame(tick);
		var dt = last ? Math.min((now - last) / 1000, 1 / 20) : 1 / 60;
		last = now;
		if (paused()) return;
		clock += dt;
		frame++;
		parallax.x += (parallax.tx - parallax.x) * Math.min(1, dt * 2);
		parallax.y += (parallax.ty - parallax.y) * Math.min(1, dt * 2);
		shift.tx = document.body.classList.contains("galaxy-view") && W - REGION_L > 900 ? -(W - REGION_L) * 0.12 : 0;
		shift.x += (shift.tx - shift.x) * Math.min(1, dt * 1.5);
		stir(clock, dt);
		stepFluid(dt);
		stepDisp(dt);
		moveStars(dt);
		drawStars(clock);
		if (gl && frame % 2 === 0) drawGalaxy(clock);   // the galaxy only needs 30 fps
	}

	function renderStill(){
		if (gl) drawGalaxy(clock); else drawGalaxyFallback();
		drawStars(clock);
	}

	var resizeTimer, lastW = 0, lastH = 0;
	function resize(force){
		var w = window.innerWidth, h = window.innerHeight;
		// ignore the small height jumps of mobile browser toolbars
		if (!force && w === lastW && Math.abs(h - lastH) < 140) return;
		lastW = w; lastH = h;
		layout();
		sizeGalaxy();
		sizeFluid();
		sizeStars();
		makeStars();
		if (reduceMotion || !gl) renderStill();
	}

	window.addEventListener("resize", function(){
		clearTimeout(resizeTimer);
		resizeTimer = setTimeout(function(){ resize(false); }, 150);
	});

	layout();
	initGL();
	buildSprites();
	clock = 20;   // start with the flow already in motion
	resize(true);

	// Load the galaxy's particles (the Hubble pixels with the background removed), then fade in
	if (!gl){
		renderStill();
	} else {
		loadGalaxy(function(ok){
			if (ok){
				galaxyReady = true;
				revealAt = clock;
			}
			if (reduceMotion) renderStill();
		});
	}

	if (reduceMotion){
		renderStill();
	} else {
		if (gl) drawGalaxy(clock);
		requestAnimationFrame(tick);
	}
})();
