/* Free PDF Studio — PDF editor (extracted from edit.html; loaded after /app.js). */
      (function () {
        "use strict";

        /* Sejda-style editor, entirely in the browser: pdf.js renders and
           extracts text; PDFium (WebAssembly, MIT/Apache) permanently removes
           edited original text on export; pdf-lib writes replacements and
           added items. No file is uploaded anywhere. */

        const { getPdfLib, downloadPdfBytes } = window.PdfStudio;

        /* ---------------------------------------------------------------- DOM */
        const $ = (id) => document.getElementById(id);
        const pdfInput = $("editorPdfInput"), imgInput = $("editorImgInput");
        const openPdfBtn = $("openPdfBtn"), clearEditsBtn = $("clearEditsBtn"), applyBtn = $("applyChangesBtn");
        const statusEl = $("editorStatus"), hintEl = $("editorHint");
        const fileTitleEl = $("editorFileTitle"), fileSubEl = $("editorFileSub"), pageIndicatorEl = $("pageIndicator");
        const prevBtn = $("prevPageBtn"), nextBtn = $("nextPageBtn"), rotateBtn = $("rotatePageBtn");
        const dupBtn = $("duplicatePageBtn"), delBtn = $("deletePageBtn"), insertBtn = $("insertBlankPageBtn");
        const stage = $("editorStage"), sheet = $("sheetContainer"), canvas = $("pdfRenderCanvas"), overlay = $("pdfOverlayLayer");
        const toolFontFamily = $("toolFontFamily"), toolFontWeight = $("toolFontWeight"), toolFontSize = $("toolFontSize"), toolColor = $("toolColor");
        const toolLinkInput = $("toolLinkInput"), toolFormType = $("toolFormType"), toolFormValue = $("toolFormValue"), toolShapeType = $("toolShapeType");
        const toolShapeBorderColor = $("toolShapeBorderColor"), toolShapeBorderWidth = $("toolShapeBorderWidth");
        const toolShapeFill = $("toolShapeFill"), toolShapeFillColor = $("toolShapeFillColor");
        const toolShapeOpacity = $("toolShapeOpacity"), toolShapeOpacityLabel = $("toolShapeOpacityLabel");
        const toolAnnotateColor = $("toolAnnotateColor"), finishPolygonBtn = $("finishPolygonBtn");
        const activeToolHint = $("activeToolHint"), showSegToggle = $("showSegToggle");
        const findBar = $("findBar"), findQueryInput = $("findQueryInput"), findRunBtn = $("findRunBtn"), findResultText = $("findResultText");
        const replaceQueryInput = $("replaceQueryInput"), replaceAllBtn = $("replaceAllBtn");
        const dropEmpty = $("dropEmpty"), thumbStrip = $("thumbStrip"), fitZoomBtn = $("fitZoomBtn"), zoomLabel = $("zoomLabel");
        const zoomInBtn = $("zoomInBtn"), zoomOutBtn = $("zoomOutBtn");
        const sigModal = $("sigModal"), sigPad = $("sigPadCanvas");

        /* -------------------------------------------------------------- STATE
           Everything the user adds is stored in PDF POINTS on the page's
           unrotated, top-left based coordinate system. Zoom / rotation / page
           changes therefore never move anything. */
        const S = {
          tool: "select",
          zoom: 1,
          bytes: null,              // original PDF (ArrayBuffer)
          file: null,
          name: "document.pdf",
          pdf: null,                // pdf.js document
          pages: [],                // [{id, src, rot, w, h, items:[]}]  src === null => blank page
          cur: 0,
          baseDims: {},             // src -> {W,H} in points (as displayed)
          edits: {},                // text edits   (segment id -> edit)
          assets: {},               // id -> {src, mime, w, h}
          undo: [], redo: [],
          selected: null,           // selected item id
          browserSegs: {},          // src -> segments from pdf.js
          pageRot: {},              // src -> intrinsic PDF rotation
          thumbToken: 0,
          editor: null,             // active inline editor
          scale: 1,                 // CSS px per point
          dpr: 1,
          renderSeq: 0,
          renderTask: null,
          pendingImage: null,       // asset id ready to place
          poly: null,               // in-progress polygon {pageId, pts:[[x,y]...]} in points
          signature: null,          // asset id
        };

        const uid = (p) => (p || "i") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const curPage = () => S.pages[S.cur];
        const BASELINE = { sans: 0.94, serif: 0.93, mono: 0.87 }; // baseline position inside a 1.2 line box
        const say = (t) => { statusEl.textContent = t; };

        function hexToRgb01(hex) {
          const c = (hex || "#000000").replace("#", "");
          const f = c.length === 3 ? c.split("").map((x) => x + x).join("") : c;
          const n = parseInt(f, 16) || 0;
          return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
        }
        const intToHex = (n) => "#" + (Number(n || 0) & 0xffffff).toString(16).padStart(6, "0");
        const hexToInt = (h) => parseInt((h || "#000000").replace("#", ""), 16) || 0;
        const rgbToHex = (r, g, b) => "#" + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");

        function fontStack(family, bold, italic, st) {
          const base =
            family === "serif" ? 'Georgia, "Times New Roman", Times, serif'
            : family === "mono" ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace'
            : family === "condensed" ? '"Arial Narrow", "Roboto Condensed", "Liberation Sans Narrow", Arial, sans-serif'
            : 'Arial, Helvetica, "Liberation Sans", system-ui, sans-serif';
          const weight = (st && st.weight) || (bold ? 700 : 400);
          let fontFamily = base, useWeight = weight, useItalic = italic;
          if (st && (st.matchKey || st.family)) {
            const resolved = ensurePreviewFont(Object.assign({}, st, { family, weight, bold, italic }));
            if (resolved) {
              fontFamily = '"' + previewFontName(resolved) + '", ' + base;
              /* Ask for exactly the weight/style of the loaded file.
                 Asking for 700 when the (already bold) file was
                 registered as a 400 face made the browser synthesise
                 ANOTHER layer of bold on top in preview (edited text
                 looked much heavier than the original), while export
                 used the plain bold file. Preview and export must
                 render the same glyphs. */
              useWeight = resolved.weight; useItalic = resolved.italic;
            }
          }
          return { fontFamily, fontWeight: String(useWeight), fontStyle: useItalic ? "italic" : "normal" };
        }
        const weightName = (b, i) => (b && i ? "bolditalic" : b ? "bold" : i ? "italic" : "regular");

        /* ------------------------------------------------ FONT MATCHING
           Edited text must keep the original font, size and thickness.
           The embedded original is usually a subset (missing glyphs for
           new text) and often proprietary, so we substitute the
           metric-compatible open font (Calibri->Carlito, Arial->Arimo,
           Times->Tinos, Courier->Cousine, Cambria->Caladea,
           Georgia->Gelasio, condensed->Roboto Condensed, ...), load the
           SAME pinned TTF for preview (FontFace) and embed it on export
           (fontkit), at the exact original size and nearest weight.
           Every TTF is SHA-256 verified before use; any failure falls
           back to the standard PDF fonts. */
        const FONT_FILES = {
          "arimo":{pkg:"arimo",ver:"0.4.3",label:"Arimo",w:{400:["400Regular/Arimo_400Regular.ttf","88cc899855d30f9c779b73c3319d0e077b098f927187aafce11ca029add707a6","400Regular_Italic/Arimo_400Regular_Italic.ttf","6bd2c6a6fa87f4566cf0a92c5834884597acbd7be9719e550837865ac4167a42"],500:["500Medium/Arimo_500Medium.ttf","d7da3d766ed7121c8f1f318a4d123bd98cbaa28b3bef16870b06e746281cb088","500Medium_Italic/Arimo_500Medium_Italic.ttf","a03b6ed8879e93a96594e6c480ebb0865fc156bcf848997b43ef844e644f31e4"],600:["600SemiBold/Arimo_600SemiBold.ttf","082e624feb8e58a2aec688bbf8c24aedb37ff07418fdace66c42f270c4d8312d","600SemiBold_Italic/Arimo_600SemiBold_Italic.ttf","26d007cc8693e735ab37079bcdb59a5a8f31f1603e98ad97df5d61af154ff82c"],700:["700Bold/Arimo_700Bold.ttf","ec96ac9fdd94766f66f6140c1375bf011577558f88d43f76b3b59307d2a6bca3","700Bold_Italic/Arimo_700Bold_Italic.ttf","b42b19c10bf5d526f00068303a643282c3df55a79c6fa2eea80b4a078a4a705a"]}},
          "carlito":{pkg:"carlito",ver:"0.4.1",label:"Carlito",w:{400:["400Regular/Carlito_400Regular.ttf","ca019755404c45627a8566915df99068949dc32ee2bce48d6aeee7542d2a0a89","400Regular_Italic/Carlito_400Regular_Italic.ttf","074cd1b89d53765d90d0ed3b4bfe49523efaaf4f3f430c006bc3233778b0ebb5"],700:["700Bold/Carlito_700Bold.ttf","51edbfa32d8af939913ae1f4ad0a5173e32083499218c133384638090295f0b0","700Bold_Italic/Carlito_700Bold_Italic.ttf","25f5672c1985d168d6bc2973864fc5a7e374bb95fe8d0f91cff47ae17fa67691"]}},
          "caladea":{pkg:"caladea",ver:"0.4.2",label:"Caladea",w:{400:["400Regular/Caladea_400Regular.ttf","59faf27a90dee5c1b7813b12b26c725ea88adc1bfe37b0ac8e0b8b32a5732c2a","400Regular_Italic/Caladea_400Regular_Italic.ttf","669e65b265d40899b59d7f3531ca136b7e0fda80a3d1b5d47bbe7825be81fbe3"],700:["700Bold/Caladea_700Bold.ttf","11d1e1dc461d1e491b6a396d91934c3bb09d06a77cc3d21ad0b10346c39c3ec2","700Bold_Italic/Caladea_700Bold_Italic.ttf","93d7c2003fe3fd8381cbd518af6cc2f4b510a37c7741c49a95893b6da8edbbc7"]}},
          "tinos":{pkg:"tinos",ver:"0.4.2",label:"Tinos",w:{400:["400Regular/Tinos_400Regular.ttf","924ef269e73da94c1803ff68877f5d998dd16605c5ffad82ee181034f8a1fffe","400Regular_Italic/Tinos_400Regular_Italic.ttf","4a52de5bcf70e37bd71949f8a85302b75795a1943aedffbbee4f2db7744e1c81"],700:["700Bold/Tinos_700Bold.ttf","576a19b5dc026cafe6ae8fde4c849588dae6475cf5d912cebdf2827388c43ad9","700Bold_Italic/Tinos_700Bold_Italic.ttf","10c90ef7896d758923c06a1485d7824cdb457466da0bf7d42f81c5228931281b"]}},
          "cousine":{pkg:"cousine",ver:"0.4.3",label:"Cousine",w:{400:["400Regular/Cousine_400Regular.ttf","ca2264d6750d6c47df703be4486361a37ab943d42de6ea2bf794b7c7af767799","400Regular_Italic/Cousine_400Regular_Italic.ttf","f1626b7287db36af8ba2ff88840c82f121f4cbda8971fe3f717f975e9fd782a8"],700:["700Bold/Cousine_700Bold.ttf","f03c46c4bc5c0a3af4a1f4fbe5e3e16954581cced05cea20b3bffe12740d99d3","700Bold_Italic/Cousine_700Bold_Italic.ttf","acb798f3629cda0041fbd6234237cf549a1b932792f2a71b0986eb3e1382ed37"]}},
          "gelasio":{pkg:"gelasio",ver:"0.4.1",label:"Gelasio",w:{400:["400Regular/Gelasio_400Regular.ttf","44aae47442ad39e623788930f38f1e702febcf094c284c5058bf49f7da23de9a","400Regular_Italic/Gelasio_400Regular_Italic.ttf","2b24b3d41c06d030a31db6610454595775e572a2992d73171cab783407d202a8"],500:["500Medium/Gelasio_500Medium.ttf","9768a7772099ba233e1949e8a269bafca114056adc511d8b02c2b52ddc60bbd2","500Medium_Italic/Gelasio_500Medium_Italic.ttf","943f55fdea21b498ff2a85139097897ccf2e9a69b8f71c7bb7b39b738a468197"],600:["600SemiBold/Gelasio_600SemiBold.ttf","32a15f95f080df0aca6575a29fed38ec1d8f1309c7d7f4dd815ca29819dbc99b","600SemiBold_Italic/Gelasio_600SemiBold_Italic.ttf","3b4921d46e1ce605348b45c66d9ca9c81758f33addf23770926b426942191145"],700:["700Bold/Gelasio_700Bold.ttf","fade86eca52203e2ccaf9aee494aa4b0335589879738c47e9d92a53630696d10","700Bold_Italic/Gelasio_700Bold_Italic.ttf","24f1cb5cf5f765acc5d744a54a6c5dfe34723e58842f5b1b696716497e032852"]}},
          "roboto":{pkg:"roboto",ver:"0.4.3",label:"Roboto",w:{300:["300Light/Roboto_300Light.ttf","cce4405e885544376ce20621001274e2ac9080a171ad4d2e097bf04d790157ea","300Light_Italic/Roboto_300Light_Italic.ttf","8711097e1a718e29d5cfde77c529b168fe96a0de38bb3c9d8d484f5bbc36bb01"],400:["400Regular/Roboto_400Regular.ttf","15256405ecb0d880678833a582760efad538ab2932318b52c8105b267d159459","400Regular_Italic/Roboto_400Regular_Italic.ttf","6a372c348dc20c246b92d60b9bda3c0a9ffedc129790ed3f31faf89daa99d793"],500:["500Medium/Roboto_500Medium.ttf","79343dc641a2e8d48a703a4667b71fc8dc6565cc8ce47dfc34fc52c12aadbf38","500Medium_Italic/Roboto_500Medium_Italic.ttf","1bdb6f190ea0b5a41f333e276a5fcf26244dbc621a5d2077144dbf5a39f0ef83"],600:["600SemiBold/Roboto_600SemiBold.ttf","32fe2086b0e54eca85a68eb74e3d89bb16a7ffe59085d6dc7d079f5b3c26d6ab","600SemiBold_Italic/Roboto_600SemiBold_Italic.ttf","d39ce04ed4833809795c4d83d8e66e91aaa687db9023b86e80c92e48395cd7d4"],700:["700Bold/Roboto_700Bold.ttf","4aaf8c5b661a386998c2e70cf2b87e2440f5404e0b8fd81164f0413fb3435ec6","700Bold_Italic/Roboto_700Bold_Italic.ttf","c6a5e7c224d3bf6698e5d3c124f0f0220cad20d5d413920447a96f033a0292ee"],800:["800ExtraBold/Roboto_800ExtraBold.ttf","43d5ce98c58336045220fa1dac2bd22281b1aab3eca66785cb34eb3ad1dfe1a5","800ExtraBold_Italic/Roboto_800ExtraBold_Italic.ttf","14cf06159e9f486267d4892fbe38ab0806d596c9a9a3c664c69bf2b863c5c7d8"],900:["900Black/Roboto_900Black.ttf","27bccdc7ead7eb5754e950c4c4eaa9a35f2b4ae1a29164921017285bebb82a02","900Black_Italic/Roboto_900Black_Italic.ttf","c3e3432dd52e1b566c410408f7625e14b7702f5b9e05cc478936297ca488fe0e"]}},
          "roboto-condensed":{pkg:"roboto-condensed",ver:"0.4.2",label:"Roboto Condensed",w:{300:["300Light/RobotoCondensed_300Light.ttf","5db61710892b153666e0b71ebfa62eb0e5328fc9c4474f871800adc2e5c9a9f1","300Light_Italic/RobotoCondensed_300Light_Italic.ttf","0e329cd64351654740a78643dd27495d2564ac5951a0febf134ce6ed9aaaa0d0"],400:["400Regular/RobotoCondensed_400Regular.ttf","3d77ebb1e496ddf072704e61b6c9f82768a4c60a0f063936eb1964f93237d2b5","400Regular_Italic/RobotoCondensed_400Regular_Italic.ttf","f43920e09679a6881f03d8b3bd8185cb394773e89f6bfd13950aa18c4a709bf5"],500:["500Medium/RobotoCondensed_500Medium.ttf","a41b11eeca3538f8f4440d1e9463cad692bbf6a06eef55e2eb17822a5e8bf9a8","500Medium_Italic/RobotoCondensed_500Medium_Italic.ttf","d8b3c2ef348ec42a7856c775f048c20bb82294500a4663b16438d66ea6c56327"],600:["600SemiBold/RobotoCondensed_600SemiBold.ttf","de596195f5f17d854dfafda755e17322ad368c4ea727570fa8cc7ad3b3404b32","600SemiBold_Italic/RobotoCondensed_600SemiBold_Italic.ttf","03f0e6698f56216a00c4833e2bcbfd42e1e5c8afc554f3a835d666a843af9b5f"],700:["700Bold/RobotoCondensed_700Bold.ttf","b5144f9355fa2a666404583399b7ccffda4c9491a201e9740cd5b00656281611","700Bold_Italic/RobotoCondensed_700Bold_Italic.ttf","78e0a46011374e148729f4e59caef6808c789734145d64d9fdcfa4854da51ebf"],800:["800ExtraBold/RobotoCondensed_800ExtraBold.ttf","31c4a19ee1e974ba3cadca6db5af63128dd3dd48ddba914ed6e2ff10643aa8c2","800ExtraBold_Italic/RobotoCondensed_800ExtraBold_Italic.ttf","163a3b327474abe9dcac78d143117ceddcacf4de4aadb80f830044d02ca2017e"],900:["900Black/RobotoCondensed_900Black.ttf","645e05c380667bbd9160e28c3cde811753272d0d86667cb63a739fb6edf876f0","900Black_Italic/RobotoCondensed_900Black_Italic.ttf","698cea606a39925a7e0bf5790cec6353571faeffdc1b514b6d5f1e0e499a6004"]}},
          "open-sans":{pkg:"open-sans",ver:"0.4.2",label:"Open Sans",w:{300:["300Light/OpenSans_300Light.ttf","0ceb0091b5426ef576c9e8f9f17fb010c3bddbb405250742887eeba92b382b4d","300Light_Italic/OpenSans_300Light_Italic.ttf","a76fba7c9af22f79197d92933a062ce686ef691d26b075880041a69c8c510268"],400:["400Regular/OpenSans_400Regular.ttf","33e93bec67d91c396876db50694213802a39e43a911bb5c22322f0dbdf4d5e43","400Regular_Italic/OpenSans_400Regular_Italic.ttf","dd74eb2d271b57ef5c382a97403818715bfb6b1d53d7fa6da9c88336763651fb"],500:["500Medium/OpenSans_500Medium.ttf","23e3e3945f88eaeb3152fc70eab7377e0c76f3a3c28f2f24b041f87fb8b001a3","500Medium_Italic/OpenSans_500Medium_Italic.ttf","4033e6aa44ec9e7555707b1db0fda677aaef877522e3888a9d4b998e1827172a"],600:["600SemiBold/OpenSans_600SemiBold.ttf","126a7c4db92d11e83360fb8cb120b880a5a619845fd545a7556d41e96d1aa9e7","600SemiBold_Italic/OpenSans_600SemiBold_Italic.ttf","c8835e06674734947f3efed7550096ed07f84789d97e5c20db86b761de81c262"],700:["700Bold/OpenSans_700Bold.ttf","5f4c6f0c6beae94863a099a7a538059c480f91587f1abffc06552e9fa3a44f40","700Bold_Italic/OpenSans_700Bold_Italic.ttf","c7e0a936ff0f08b6726cf205126a5e6dd6ae1340111325f7e86cbba1408e82d7"],800:["800ExtraBold/OpenSans_800ExtraBold.ttf","1c5a37e45cdeb42a94314e7beb51d8027edca0bc7e2b42f218e34475df974aa3","800ExtraBold_Italic/OpenSans_800ExtraBold_Italic.ttf","5beb62f58f3498e15301f0dc9258b551bf7c7f1011c63e8b927c1dd97b2669d4"]}},
          "lato":{pkg:"lato",ver:"0.4.1",label:"Lato",w:{300:["300Light/Lato_300Light.ttf","fb5343c4375c38b1c3026336d355335e6a5b8531cbc9c6506eb4b6f6d67c152f","300Light_Italic/Lato_300Light_Italic.ttf","6d5176f3babd0ccba79845088f8e9ede5dbb7b408fb40161963daa95a71cef2e"],400:["400Regular/Lato_400Regular.ttf","e82542aed8293f49fc83c4aaea566b1f6b4fc7a9ab5da11e6fb9bc0973b5324b","400Regular_Italic/Lato_400Regular_Italic.ttf","3be26bf6973f49df6a7dfd130041017354342bfbb023e6b9610b42daeba6de34"],700:["700Bold/Lato_700Bold.ttf","d7f0b7f2570f2f28b504da1181b4d71b1420b10be2c4fd690927f1c8ee3b19c3","700Bold_Italic/Lato_700Bold_Italic.ttf","e38611f4c0ff3251a58fe751991c39784d8f9be420b004891e0b9277228ec32f"],900:["900Black/Lato_900Black.ttf","abf64cfa14645043a7c33f76435125f8b3de79c510adb938a1c16085518d4341","900Black_Italic/Lato_900Black_Italic.ttf","e1eb271de3a571d566e534d3e521cfa46becfc789821257bc347455167d586f3"]}},
          "montserrat":{pkg:"montserrat",ver:"0.4.2",label:"Montserrat",w:{300:["300Light/Montserrat_300Light.ttf","963d772c9c44b3c401b257d693ad26006fc7bd54215957d51356b40e36353f84","300Light_Italic/Montserrat_300Light_Italic.ttf","02c8b14a1dc4f0b5920364ea7ccd966476e7450f22fc54e05e370fdfe6609141"],400:["400Regular/Montserrat_400Regular.ttf","ef9cf99f0175bef530b88934bd904fcf56f773cec6fd4dfb8ccaf7ce2bbd395e","400Regular_Italic/Montserrat_400Regular_Italic.ttf","7e87c0f96b39fbb919b30aef8991323d0b257649f391e6456bcf03c231448f49"],500:["500Medium/Montserrat_500Medium.ttf","cd161cba3a3cdcf68ad721920fcd164c87e7b7cc9e6bad510278c3fa378d91d2","500Medium_Italic/Montserrat_500Medium_Italic.ttf","6fff5b96f46799dd903d5cbf99f0901d3077e5b99843e5a92b6a3a324b6dd99f"],600:["600SemiBold/Montserrat_600SemiBold.ttf","9c4db3814875410e7d64fdc8e69676c3b84968bb15bf3ace8b3944c59fbc56b6","600SemiBold_Italic/Montserrat_600SemiBold_Italic.ttf","f858d3964389a4e45eb340d9d35c0f4515ec7ee35d079e3800a5c22d9c697d50"],700:["700Bold/Montserrat_700Bold.ttf","7fa93d7daa5c2f881a6727229c211782de6b76008fbd6346b3d7664e8fc83f43","700Bold_Italic/Montserrat_700Bold_Italic.ttf","001a59b0f2c541080033b83ca6dfacce03095d99caa3594835f51b7c6d9ce758"],800:["800ExtraBold/Montserrat_800ExtraBold.ttf","5cf0a23133ccce35f9e115b8dbbf90434201827bc2465d12f9d91bbf02cf9466","800ExtraBold_Italic/Montserrat_800ExtraBold_Italic.ttf","45ce93da96fbcff5547cf081bc979cd525c3567bd732f830febde8f29f2bffd2"],900:["900Black/Montserrat_900Black.ttf","b48e6741b9889ede4ffe3d8acfda3e6917c62127537b19fe7206cba04e6ebb63","900Black_Italic/Montserrat_900Black_Italic.ttf","0630ee6bc069c14d288cdec9e35227e140dd9272dd43db3e54a0e78ea3db3052"]}},
          "inter":{pkg:"inter",ver:"0.4.3",label:"Inter",w:{300:["300Light/Inter_300Light.ttf","b5d77067f596f8869f856ce593975c870af67421c8ed3854e88a861a47f3f422","300Light_Italic/Inter_300Light_Italic.ttf","2a10723dcb34bd195277a92db8589c8c0b0404e76704687bf2037a6c04f10848"],400:["400Regular/Inter_400Regular.ttf","a414b48aa577ef2c62ebb135341ddeef33ee26a4f5dc9f787f93c1aab08ebb50","400Regular_Italic/Inter_400Regular_Italic.ttf","c8c09e4bd08de7b901b4561f16ce9bb1ab3ffa420cfaef9f2a40286e14300e75"],500:["500Medium/Inter_500Medium.ttf","f1738576525e86db1d5cf63a6c1b56e0a7e2a2898b499ac93db95f2e7a9f9cd5","500Medium_Italic/Inter_500Medium_Italic.ttf","4da3a591da4809ef65d0ffc0085c50a859723c5574aa5608c1b7175d2dce33e1"],600:["600SemiBold/Inter_600SemiBold.ttf","f30e9d2574c3bec5144347ff965f9841c8f06857f0b7383000f8c9489a161841","600SemiBold_Italic/Inter_600SemiBold_Italic.ttf","70decc884a5641a35126dc6b7926235f888e7633691259e007ab45d01f09632c"],700:["700Bold/Inter_700Bold.ttf","fbe825cbfc749317f57a1433d3905aa9d3f388732fd29b8e8a36f34845e3bc3e","700Bold_Italic/Inter_700Bold_Italic.ttf","bcc655acbd25f44eed4894f3c65f836503476db411c540d8dd5b616ef60c1825"],800:["800ExtraBold/Inter_800ExtraBold.ttf","1b9fab96ffc7bca31a9d4cd4d660cce80b94695908ec7613afdece2b8cf803c2","800ExtraBold_Italic/Inter_800ExtraBold_Italic.ttf","952cccc4badf3d0ea5aed7e1b2434238692c196b91f94510ef8a2271a2547f13"],900:["900Black/Inter_900Black.ttf","1361749967ed6df22a31a2f320153a931b4154d7e3755d05fb98ed76bd35cb8c","900Black_Italic/Inter_900Black_Italic.ttf","9b8d51a64c80772802bfe1581893f841f748e699f2701d1ff88805c14a148448"]}},
          "noto-sans":{pkg:"noto-sans",ver:"0.4.2",label:"Noto Sans",w:{300:["300Light/NotoSans_300Light.ttf","ad161dc21b079cabda74ba05032d63f729fb54ed899e995401bde1e49e19872e","300Light_Italic/NotoSans_300Light_Italic.ttf","43c9b71cd1d78267e6cb255c2efcf7e018bbdf14721691f0a8ae16ff14957357"],400:["400Regular/NotoSans_400Regular.ttf","fe8c022f48d8dd29f17b744d16f9346f4357e16f7d4f7be58b000ae7c291b614","400Regular_Italic/NotoSans_400Regular_Italic.ttf","feb3e57888ce3acb604f270c278cfb304c674306518771619ddbdefca42a066b"],500:["500Medium/NotoSans_500Medium.ttf","8c1dc004996029f804283dd398ca2a05d4d33ebcba5c0d25ea13fd2026572279","500Medium_Italic/NotoSans_500Medium_Italic.ttf","79c5da7292be70321fc0e4fec579d1e53b6bf6475e1989254a821baa228e5c04"],600:["600SemiBold/NotoSans_600SemiBold.ttf","e691fe27813ec6ed11d0a5be4c6c1f6739996ed682462eaa3244a6185217dd6c","600SemiBold_Italic/NotoSans_600SemiBold_Italic.ttf","2278c2c315883b452a3ae4387f57638490c9d7645e334c961129af4e744a4150"],700:["700Bold/NotoSans_700Bold.ttf","13a813c49624ae3ba3c5c6e72c5ebffc4b9e1e6ea32f421c04069b037c6ad431","700Bold_Italic/NotoSans_700Bold_Italic.ttf","7e34616e092593c340449baf9a259075a054c6419511ccf21ff0d83a1c9dd0d0"],800:["800ExtraBold/NotoSans_800ExtraBold.ttf","d0ba2f6bcc66ff9cadf6c0c8022484ba591db8a170691437485fb95b25dc18b8","800ExtraBold_Italic/NotoSans_800ExtraBold_Italic.ttf","e86f228fe098f0d2a6edbfb00a42e954c7d6c026353c1df0362145c55c130fb4"]}}
        };
        const FONTKIT_URL = "https://cdn.jsdelivr.net/npm/@pdf-lib/fontkit@1.1.1/dist/fontkit.umd.min.js";
        const FONTKIT_SHA384 = "2p6U+1mmqF10USehFeRiyG2ESG9FwIqN+jxULn5w9jjQIihSn9Pt13dVCn/Hawjn";

        const cleanFontName = (n) => String(n || "").replace(/^[A-Z]{6}\+/, "").trim();
        /* Returns {weight, explicit}. explicit=false means the name/flags
           said nothing (generic subset name like "ArialMT"), so pixel
           stroke-width evidence may override the 400 default later. */
        function detectWeight(fname, fo) {
          const raw = cleanFontName(fname).toLowerCase();
          const low = raw.replace(/[^a-z0-9]+/g, "");
          const num = raw.match(/(?:^|[^0-9])([1-9]00)(?:[^0-9]|$)/) || low.match(/w([1-9]00)$/);
          /* Name tokens first, finest first: pdf.js bold/black flags are
             coarse (a Medium/SemiBold face can carry the bold flag), so
             trusting the flag before the name overshot Medium -> Bold. */
          if (/thin|hairline/.test(low)) return { weight: 100, explicit: true };
          if (/extralight|ultralight/.test(low)) return { weight: 200, explicit: true };
          if (/semibold|demibold|demi/.test(low)) return { weight: 600, explicit: true };
          if (/extrabold|ultrabold/.test(low)) return { weight: 800, explicit: true };
          if (/extrablack|ultrablack/.test(low)) return { weight: 900, explicit: true };
          if (/black/.test(low)) return { weight: 900, explicit: true };
          if (/heavy/.test(low)) return { weight: 800, explicit: true };
          if (/bold/.test(low)) return { weight: 700, explicit: true };
          if (/medium/.test(low)) return { weight: 500, explicit: true };
          if (/light/.test(low)) return { weight: 300, explicit: true };
          if (/regular|book|normal|roman/.test(low)) return { weight: 400, explicit: true };
          if (num) return { weight: Number(num[1]), explicit: true };
          const fw = fo && Number(fo.fontWeight || fo.weight);
          if (fw >= 100 && fw <= 900) return { weight: Math.round(fw / 100) * 100, explicit: true };
          if (fo && fo.black) return { weight: 900, explicit: true };
          if (fo && fo.bold) return { weight: 700, explicit: true };
          return { weight: 400, explicit: false };
        }
        function matchFontKey(origName, family, condensedMetrics) {
          const low = cleanFontName(origName).toLowerCase().replace(/[\s_-]+/g, "");
          if (/calibri|carlito/.test(low)) return "carlito";
          if (/cambria|caladea/.test(low)) return "caladea";
          if (/georgia|gelasio/.test(low)) return "gelasio";
          if (/times|tinos|liberationserif|nimbusroman/.test(low)) return "tinos";
          if (/courier|cousine|liberationmono/.test(low)) return "cousine";
          if (/robotocondensed|arialnarrow|liberationsansnarrow|condensed|narrow|oswald|bebas|anton/.test(low)) return "roboto-condensed";
          if (/roboto/.test(low)) return "roboto";
          if (/opensans/.test(low)) return "open-sans";
          if (/lato/.test(low)) return "lato";
          if (/montserrat/.test(low)) return "montserrat";
          if (/inter/.test(low)) return "inter";
          if (/notosans/.test(low)) return "noto-sans";
          if (/segoe|tahoma|verdana|dejavu|sourcesans|frutiger|myriad/.test(low)) return "open-sans"; // humanist sans with 500/600
          if (/sfpro|sanfrancisco|apple/.test(low)) return "inter";
          if (/arial|helvetica|arimo|liberationsans/.test(low)) return "arimo";
          if (condensedMetrics || family === "condensed") return "roboto-condensed";
          if (family === "serif") return "tinos";
          if (family === "mono") return "cousine";
          return "arimo";
        }
        const genericMatchKey = (family) => family === "serif" ? "tinos" : family === "mono" ? "cousine" : family === "condensed" ? "roboto-condensed" : "arimo";
        function nearestWeight(key, weight) {
          const avail = Object.keys((FONT_FILES[key] || {}).w || {}).map(Number);
          if (!avail.length) return 400;
          return avail.reduce((best, w) => Math.abs(w - weight) < Math.abs(best - weight) ? w : best, avail[0]);
        }
        /* Resolve a style {matchKey,family,weight,bold,italic} to a file. */
        function resolveFontFile(st) {
          const key = FONT_FILES[st.matchKey] ? st.matchKey : genericMatchKey(st.family);
          const want = st.weight || (st.bold ? 700 : 400);
          const w = nearestWeight(key, want);
          const entry = FONT_FILES[key].w[w];
          const useItalic = !!(st.italic && entry[2]);
          return { key, label: FONT_FILES[key].label, weight: w, italic: useItalic,
                   path: useItalic ? entry[2] : entry[0], sha256: useItalic ? entry[3] : entry[1],
                   url: "https://cdn.jsdelivr.net/npm/@expo-google-fonts/" + FONT_FILES[key].pkg + "@" + FONT_FILES[key].ver + "/" + (useItalic ? entry[2] : entry[0]) };
        }
        const fontBytesCache = {};   // url -> Promise<ArrayBuffer>
        async function sha256hex(buf) {
          const d = await crypto.subtle.digest("SHA-256", buf);
          return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
        }
        function fetchFontBytes(resolved) {
          if (!fontBytesCache[resolved.url]) {
            fontBytesCache[resolved.url] = (async () => {
              const r = await fetch(resolved.url);
              if (!r.ok) throw new Error("font download failed");
              const buf = await r.arrayBuffer();
              if (await sha256hex(buf) !== resolved.sha256) throw new Error("font integrity check failed");
              return buf;
            })();
            fontBytesCache[resolved.url].catch(() => { delete fontBytesCache[resolved.url]; });
          }
          return fontBytesCache[resolved.url];
        }
        const previewFontName = (resolved) => "FPS-" + resolved.key + "-" + resolved.weight + (resolved.italic ? "i" : "");
        const previewLoaded = {};
        function ensurePreviewFont(st) {
          try {
            const resolved = resolveFontFile(st);
            const name = previewFontName(resolved);
            if (!previewLoaded[name]) {
              previewLoaded[name] = fetchFontBytes(resolved)
                .then((buf) => new FontFace(name, buf, { weight: String(resolved.weight), style: resolved.italic ? "italic" : "normal" }).load())
                .then((face) => { document.fonts.add(face); })
                .catch(() => { delete previewLoaded[name]; });
            }
            return resolved;
          } catch (_) { return null; }
        }
        let fontkitPromise = null;
        function loadFontkit() {
          if (window.fontkit) return Promise.resolve(window.fontkit);
          if (!fontkitPromise) fontkitPromise = (async () => {
            const r = await fetch(FONTKIT_URL);
            if (!r.ok) throw new Error("fontkit download failed");
            const buf = await r.arrayBuffer();
            const d = await crypto.subtle.digest("SHA-384", buf);
            const b64 = btoa(String.fromCharCode(...new Uint8Array(d)));
            if (b64 !== FONTKIT_SHA384) throw new Error("fontkit integrity check failed");
            const url = URL.createObjectURL(new Blob([buf], { type: "text/javascript" }));
            try {
              await new Promise((res, rej) => {
                const sc = document.createElement("script");
                sc.src = url; sc.onload = res; sc.onerror = rej;
                document.head.appendChild(sc);
              });
            } finally { URL.revokeObjectURL(url); }
            if (!window.fontkit) throw new Error("fontkit did not initialise");
            return window.fontkit;
          })();
          fontkitPromise.catch(() => { fontkitPromise = null; });
          return fontkitPromise;
        }


        async function libsReady() {
          for (let i = 0; i < 100 && (!window.pdfjsLib || !window.PDFLib); i++) await sleep(50);
          if (!window.pdfjsLib) throw new Error("pdf.js did not load. Check your connection and refresh.");
          if (!window.PDFLib) throw new Error("pdf-lib did not load. Check your connection and refresh.");
        }

        /* --------------------------------------------------------- UNDO / REDO */
        function snapshot() {
          return JSON.stringify({ pages: S.pages, edits: S.edits, cur: S.cur });
        }
        function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 60) S.undo.shift(); S.redo = []; }
        function restore(snap) {
          const d = JSON.parse(snap);
          S.pages = d.pages; S.edits = d.edits; S.cur = clamp(d.cur, 0, Math.max(0, S.pages.length - 1));
          S.selected = null;
        }
        async function undo() {
          await finishEditing();
          const s = S.undo.pop();
          if (!s) { say("Nothing left to undo."); return; }
          S.redo.push(snapshot()); restore(s);
          updateButtons(); await renderPage(); say("Undid last change.");
        }
        async function redo() {
          await finishEditing();
          const s = S.redo.pop();
          if (!s) { say("Nothing to redo."); return; }
          S.undo.push(snapshot()); restore(s);
          updateButtons(); await renderPage(); say("Redid change.");
        }

        /* ------------------------------------------------------- LOAD A FILE */
        openPdfBtn.addEventListener("click", () => { pdfInput.value = ""; pdfInput.click(); });
        dropEmpty.addEventListener("click", () => { pdfInput.value = ""; pdfInput.click(); });
        dropEmpty.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pdfInput.click(); } });

        async function loadPdfFile(f) {
          if (!f) return;
          if (!/pdf$/i.test(f.type || "") && !/\.pdf$/i.test(f.name || "")) { say("Please choose a PDF file."); return; }
          try {
            await libsReady();
            say("Loading PDF...");
            S.file = f; S.name = f.name || "document.pdf";
            S.bytes = await f.arrayBuffer();
            S.pdf = await pdfjsLib.getDocument({ data: S.bytes.slice(0) }).promise;
            S.pages = Array.from({ length: S.pdf.numPages }, (_, i) => ({ id: uid("p"), src: i, rot: 0, w: 0, h: 0, items: [] }));
            S.cur = 0; S.edits = {}; S.undo = []; S.redo = []; S.selected = null;
            S.browserSegs = {}; S.baseDims = {}; S.pageRot = {}; S.thumbCache = {}; thumbSig = ""; S.zoom = 1;
            fileTitleEl.textContent = S.name;
            fileSubEl.textContent = S.pages.length + " page(s) · edited locally, never uploaded";
            sheet.style.display = "block"; dropEmpty.style.display = "none";
            updateButtons();
            await renderPage();
            if (window.innerWidth < 760) sheet.scrollIntoView({ block: "start", behavior: "smooth" });
            say("Loaded. Click any text to edit it, or use the toolbar to add content.");
          } catch (err) {
            say("Error loading PDF: " + (err.message || err));
          }
        }
        pdfInput.addEventListener("change", () => loadPdfFile(pdfInput.files && pdfInput.files[0]));
        ["dragenter", "dragover"].forEach((ev) => document.addEventListener(ev, (e) => {
          if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { e.preventDefault(); dropEmpty.classList.add("drag-over"); }
        }));
        document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) dropEmpty.classList.remove("drag-over"); });
        document.addEventListener("drop", (e) => {
          if (!e.dataTransfer || !e.dataTransfer.files.length) return;
          e.preventDefault(); dropEmpty.classList.remove("drag-over");
          loadPdfFile(e.dataTransfer.files[0]);
        });

        /* ------------------------------------------------------------ BUTTONS */
        function updateButtons() {
          const ready = S.pages.length > 0;
          prevBtn.disabled = !ready || S.cur <= 0;
          nextBtn.disabled = !ready || S.cur >= S.pages.length - 1;
          rotateBtn.disabled = dupBtn.disabled = insertBtn.disabled = clearEditsBtn.disabled = applyBtn.disabled = fitZoomBtn.disabled = zoomInBtn.disabled = zoomOutBtn.disabled = !ready;
          zoomLabel.textContent = Math.round(S.zoom * 100) + "%";
          delBtn.disabled = !ready || S.pages.length <= 1;
          pageIndicatorEl.textContent = ready ? "Page " + (S.cur + 1) + " / " + S.pages.length : "Page 0 / 0";
          const n = Object.keys(S.edits).length + S.pages.reduce((a, pg) => a + pg.items.length, 0);
          applyBtn.textContent = n ? "Apply changes (" + n + ") >" : "Apply changes >";
          renderThumbs();
        }
        let thumbSig = "";
        /* Page previews. NOTE: canvas cloning does NOT copy the bitmap
           (that was the blank-thumbnail bug) — always drawImage the cached
           canvas into a fresh canvas. Rendering is async per page so a
           10+ page document never blocks the editor. */
        function thumbCanvasCopy(src) {
          const c = document.createElement("canvas");
          c.width = src.width; c.height = src.height;
          c.getContext("2d").drawImage(src, 0, 0);
          return c;
        }
        async function renderThumbs() {
          const sig = S.pages.map((pg) => pg.id + ":" + pg.src + ":" + pg.rot).join("|") + "#" + S.cur;
          if (sig === thumbSig) return; thumbSig = sig;
          const token = ++S.thumbToken;
          thumbStrip.classList.toggle("has-pages", S.pages.length >= 1);
          thumbStrip.innerHTML = "";
          if (!S.pdf || S.pages.length < 1) return;
          S.thumbCache = S.thumbCache || {};
          for (let i = 0; i < S.pages.length; i++) {
            const pg = S.pages[i];
            const btn = document.createElement("button");
            btn.type = "button"; btn.className = "thumb-btn" + (i === S.cur ? " active" : "");
            btn.title = "Go to page " + (i + 1);
            btn.setAttribute("aria-label", "Page " + (i + 1) + " preview");
            const label = document.createElement("div"); label.textContent = String(i + 1);
            btn.addEventListener("click", () => goto(i));
            thumbStrip.appendChild(btn);
            if (pg.src === null) {
              const ph = document.createElement("div"); ph.className = "thumb-placeholder"; ph.textContent = "Blank";
              btn.append(ph, label); continue;
            }
            const cacheKey = pg.src + ":" + pg.rot;
            if (S.thumbCache[cacheKey]) { btn.append(thumbCanvasCopy(S.thumbCache[cacheKey]), label); continue; }
            const ph = document.createElement("div"); ph.className = "thumb-placeholder"; ph.textContent = "…";
            btn.append(ph, label);
            try {
              const page = await S.pdf.getPage(pg.src + 1);
              if (token !== S.thumbToken) return;
              const vp = page.getViewport({ scale: 0.22, rotation: ((page.rotate || 0) + pg.rot) % 360 });
              const c = document.createElement("canvas");
              c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
              const cx = c.getContext("2d"); cx.fillStyle = "#ffffff"; cx.fillRect(0, 0, c.width, c.height);
              await page.render({ canvasContext: cx, canvas: c, viewport: vp }).promise;
              if (token !== S.thumbToken) return;
              S.thumbCache[cacheKey] = c;
              ph.replaceWith(thumbCanvasCopy(c));
            } catch (_) { ph.textContent = "Page"; }
          }
        }

        /* --------------------------------------------------- GEOMETRY HELPERS */
        function baseDimsOf(pg) {
          if (pg.src === null) return { W: pg.w, H: pg.h };
          return S.baseDims[pg.src] || { W: 595.28, H: 841.89 };
        }
        // container px  <->  base points (taking the user's page rotation into account)
        function contToBase(cx, cy) {
          const pg = curPage(); const { W, H } = baseDimsOf(pg); const s = S.scale;
          const Ws = W * s, Hs = H * s;
          let bx, by;
          switch (pg.rot) {
            case 90: bx = cy; by = Hs - cx; break;
            case 180: bx = Ws - cx; by = Hs - cy; break;
            case 270: bx = Ws - cy; by = cx; break;
            default: bx = cx; by = cy;
          }
          return { x: bx / s, y: by / s };
        }
        function deltaToBase(dx, dy) {
          const s = S.scale; let bx, by;
          switch (curPage().rot) {
            case 90: bx = dy; by = -dx; break;
            case 180: bx = -dx; by = -dy; break;
            case 270: bx = -dy; by = dx; break;
            default: bx = dx; by = dy;
          }
          return { x: bx / s, y: by / s };
        }
        function evToPt(e) {
          const r = overlay.getBoundingClientRect();
          return contToBase(e.clientX - r.left, e.clientY - r.top);
        }

        /* Sample the page background around a box (points) from the rendered canvas. */
        function sampleBg(x, y, w, h) {
          try {
            if (curPage().rot !== 0) return "#ffffff";
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            const k = S.scale * S.dpr, off = 2 * S.dpr;
            const X0 = x * k - off, Y0 = y * k - off, X1 = (x + w) * k + off, Y1 = (y + h) * k + off;
            const pts = [];
            for (let i = 0; i < 5; i++) {
              const fx = X0 + ((X1 - X0) * (i + 0.5)) / 5, fy = Y0 + ((Y1 - Y0) * (i + 0.5)) / 5;
              pts.push([fx, Y0], [fx, Y1], [X0, fy], [X1, fy]);
            }
            const rs = [], gs = [], bs = [];
            for (const [px, py] of pts) {
              const ix = Math.floor(px), iy = Math.floor(py);
              if (ix < 0 || iy < 0 || ix >= canvas.width || iy >= canvas.height) continue;
              const d = ctx.getImageData(ix, iy, 1, 1).data;
              rs.push(d[0]); gs.push(d[1]); bs.push(d[2]);
            }
            if (!rs.length) return "#ffffff";
            const med = (a) => a.sort((p, q) => p - q)[Math.floor(a.length / 2)];
            return rgbToHex(med(rs), med(gs), med(bs));
          } catch (_) { return "#ffffff"; }
        }

        /* ------------------------------------------------------ PAGE RENDERING */
        async function renderPage() {
          if (!S.pages.length) return;
          await finishEditing();
          const seq = ++S.renderSeq;
          if (S.renderTask) { try { S.renderTask.cancel(); } catch (_) {} S.renderTask = null; }
          const pg = curPage();
          updateButtons();

          let W, H, intrinsic = 0, page = null;
          if (pg.src === null) { W = pg.w; H = pg.h; }
          else {
            page = await S.pdf.getPage(pg.src + 1);
            const vp1 = page.getViewport({ scale: 1 });
            W = vp1.width; H = vp1.height; intrinsic = page.rotate || 0;
            S.baseDims[pg.src] = { W, H }; S.pageRot[pg.src] = intrinsic;
          }
          if (seq !== S.renderSeq) return;

          const swap = pg.rot === 90 || pg.rot === 270;
          const availW = Math.max(240, stage.clientWidth - (stage.clientWidth < 760 ? 18 : 76));
          const fit = clamp(availW / (swap ? H : W), 0.35, 2.2);
          S.scale = fit * S.zoom;
          S.dpr = Math.min(window.devicePixelRatio || 1, 2);
          const cssW = Math.round((swap ? H : W) * S.scale), cssH = Math.round((swap ? W : H) * S.scale);

          canvas.width = Math.max(1, Math.round(cssW * S.dpr));
          canvas.height = Math.max(1, Math.round(cssH * S.dpr));
          canvas.style.width = cssW + "px"; canvas.style.height = cssH + "px";
          overlay.style.width = cssW + "px"; overlay.style.height = cssH + "px";
          sheet.style.width = cssW + "px"; sheet.style.height = cssH + "px";

          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
          if (page) {
            const vp = page.getViewport({ scale: S.scale * S.dpr, rotation: (intrinsic + pg.rot) % 360 });
            const task = page.render({ canvasContext: ctx, canvas, viewport: vp });
            S.renderTask = task;
            try { await task.promise; } catch (e) { if (e && e.name === "RenderingCancelledException") return; throw e; }
            S.renderTask = null;
            if (seq !== S.renderSeq) return;
            if (!S.browserSegs[pg.src]) S.browserSegs[pg.src] = await extractBrowserSegs(page, pg.src);
            if (pg.rot === 0) await ensureColorSample(page, pg.src, intrinsic, canvas, S.scale * S.dpr);
            if (seq !== S.renderSeq) return;
          }
          await renderOverlay();
        }

        /* Sample actual ink + background colours and stroke thickness for
           segments from a rendered page canvas (k = canvas px per PDF
           point). Colour uses CORE ink pixels only (distance-from-bg in
           the top band): a plain median over all ink pixels is dominated
           by anti-aliased edges, which lightens/desaturates the colour
           (white-on-navy sampled as grey, slate as washed-out grey).
           Background is the mode of the ring around the segment.
           When the font name gave no explicit weight, median horizontal
           ink run length (stem width) normalised by font size classifies
           regular / semibold / bold. */
        function sampleSegColors(cv, segs, k) {
          try {
            const ctx = cv.getContext("2d", { willReadFrequently: true });
            const med = (a) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : 255;
            const pct = (a, q) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))] : 0;
            for (const seg of segs || []) {
              if (seg.colorSampled && ((seg.sampleScale || 0) >= 2.5 || k < 2.5)) continue;
              const [x0, y0, x1, y1] = seg.bbox;
              const pad = clamp((seg.size || 12) * 0.22, 1.5, 4);
              const X = Math.max(0, Math.floor((x0 - pad) * k)), Y = Math.max(0, Math.floor((y0 - pad) * k));
              const X2 = Math.min(cv.width, Math.ceil((x1 + pad) * k)), Y2 = Math.min(cv.height, Math.ceil((y1 + pad) * k));
              const W = X2 - X, H = Y2 - Y;
              if (W < 3 || H < 3) continue;
              const ix0 = Math.max(0, Math.floor(x0 * k) - X), iy0 = Math.max(0, Math.floor(y0 * k) - Y);
              const ix1 = Math.min(W, Math.ceil(x1 * k) - X), iy1 = Math.min(H, Math.ceil(y1 * k) - Y);
              const d = ctx.getImageData(X, Y, W, H).data;
              const pxAt = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
              // background: mode (quantised) of ring pixels outside the bbox
              const buckets = new Map();
              for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
                if (x >= ix0 && x < ix1 && y >= iy0 && y < iy1) continue;
                const px = pxAt(x, y);
                const key = (px[0] >> 4) + "," + (px[1] >> 4) + "," + (px[2] >> 4);
                if (!buckets.has(key)) buckets.set(key, []);
                buckets.get(key).push(px);
              }
              let ring = [];
              for (const v of buckets.values()) if (v.length > ring.length) ring = v;
              if (!ring.length) { // bbox fills the sample: fall back to border
                for (let x = 0; x < W; x++) { ring.push(pxAt(x, 0), pxAt(x, H - 1)); }
                for (let y = 0; y < H; y++) { ring.push(pxAt(0, y), pxAt(W - 1, y)); }
              }
              const bg = [0, 1, 2].map((c) => med(ring.map((px) => px[c])));
              seg.bg = rgbToHex(bg[0], bg[1], bg[2]);
              // ink candidates inside the bbox
              const cand = [];
              for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) {
                const px = pxAt(x, y);
                const dist = Math.hypot(px[0] - bg[0], px[1] - bg[1], px[2] - bg[2]);
                if (dist > 36) cand.push({ px, dist, x, y });
              }
              if (cand.length < 3) { seg.colorHex = "#000000"; seg.colorSampled = true; seg.sampleScale = k; continue; }
              const dists = cand.map((c) => c.dist);
              const coreDist = Math.max(50, pct(dists, 0.95) * 0.82);
              let core = cand.filter((c) => c.dist >= coreDist);
              if (core.length < 3) core = cand.slice().sort((a, b) => b.dist - a.dist).slice(0, Math.max(3, cand.length >> 3));
              seg.colorHex = rgbToHex(
                med(core.map((c) => c.px[0])), med(core.map((c) => c.px[1])), med(core.map((c) => c.px[2])));
              // Stroke width: MEAN horizontal ink-run length / em.
              // (Median runs quantise to whole pixels at 3px/pt and
              // lumped 500/600/700 together.) Calibrated 2026-12-24 on
              // Arimo/Carlito/Roboto/Open Sans/Inter/Noto/Lato/Tinos at
              // 9-18pt: mean ratios ~0.08 (300), 0.11 (400), 0.13 (500),
              // 0.145 (600), 0.16 (700), 0.185 (800); Carlito/Lato Bold
              // measure ~0.144 (semibold-thick), which is exactly why
              // nominal weight alone overshoots for some families.
              // Boundaries sit a touch high: err lighter, never heavier.
              const emPx = Math.max(4, (seg.size || 12) * k);
              const lo = Math.min(24, coreDist * 0.35), hi = Math.max(lo + 1, coreDist);
              const mask = new Set();
              for (const c of cand) if ((c.dist - lo) / (hi - lo) > 0.5) mask.add(c.y * W + c.x);
              const runs = [];
              for (let y = iy0; y < iy1; y++) {
                let run = 0;
                for (let x = ix0; x <= ix1; x++) {
                  if (x < ix1 && mask.has(y * W + x)) run++;
                  else { if (run >= 2 && run <= emPx * 0.34) runs.push(run); run = 0; }
                }
              }
              if (runs.length >= 8) {
                const meanRun = runs.reduce((a, b) => a + b, 0) / runs.length;
                seg.strokeRatio = Math.round((meanRun / emPx) * 1000) / 1000;
                /* Italic slant lengthens horizontal ink runs, which
                   pushed regular italic over the 500 boundary. */
                const adj = (seg.family === "serif" ? -0.008 : seg.family === "condensed" ? -0.004 : 0) + (seg.is_italic ? -0.012 : 0);
                const t = [0.092, 0.120, 0.136, 0.152, 0.178].map((v) => v + adj);
                const strokeWeight = seg.strokeRatio < t[0] ? 300
                  : seg.strokeRatio < t[1] ? 400
                  : seg.strokeRatio < t[2] ? 500
                  : seg.strokeRatio < t[3] ? 600
                  : seg.strokeRatio < t[4] ? 700 : 800;
                seg.strokeWeight = strokeWeight;
                if (!seg.weightExplicit) {
                  seg.weight = strokeWeight;
                } else if (seg.weight >= 600 && strokeWeight <= seg.weight - 100 &&
                           runs.length >= 20 && (seg.size || 0) >= 9.5 &&
                           (seg.text || "").trim().length >= 4 &&
                           FONT_FILES[seg.matchKey] && FONT_FILES[seg.matchKey].w[strokeWeight]) {
                  /* Name says Bold but the ink is only semibold-thick
                     (e.g. Calibri Bold measured, Arimo would replace it):
                     use the measured weight so the replacement is not
                     heavier than the original. Only when the matched
                     family actually has that intermediate file, and
                     never upgrade above the named weight. */
                  seg.weight = strokeWeight;
                }
                seg.is_bold = seg.weight >= 600;
              }
              seg.colorSampled = true; seg.sampleScale = k;
            }
          } catch (_) {}
        }
        /* Sample at >=2.5px/pt even when the on-screen zoom is small
           (mobile fit-width), where AA would corrupt colour/weight. */
        async function ensureColorSample(page, src, rot, canvas, k) {
          const segs = S.browserSegs[src] || [];
          if (!segs.some((seg) => !seg.colorSampled || (seg.sampleScale || 0) < 2.5)) return;
          if (k >= 2.5) { sampleSegColors(canvas, segs, k); return; }
          try {
            const vp = page.getViewport({ scale: 3, rotation: rot });
            const c = document.createElement("canvas");
            c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
            await page.render({ canvasContext: c.getContext("2d"), canvas: c, viewport: vp }).promise;
            sampleSegColors(c, segs, 3);
          } catch (_) { sampleSegColors(canvas, segs, k); }
        }

        /* Text segments straight from pdf.js. */
        async function extractBrowserSegs(page, src) {
          const out = [];
          try {
            const vp = page.getViewport({ scale: 1 });
            const tc = await page.getTextContent();
            let prev = null;
            const bboxOf = (origin, dir, up, w, size) => {
              const pts = [
                [origin[0] + up[0] * size * 0.92, origin[1] + up[1] * size * 0.92],
                [origin[0] - up[0] * size * 0.25, origin[1] - up[1] * size * 0.25],
                [origin[0] + dir[0] * w + up[0] * size * 0.92, origin[1] + dir[1] * w + up[1] * size * 0.92],
                [origin[0] + dir[0] * w - up[0] * size * 0.25, origin[1] + dir[1] * w - up[1] * size * 0.25],
              ];
              return [Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])),
                      Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))];
            };
            tc.items.forEach((it) => {
              if (!it.str || !it.transform) return;
              const t = pdfjsLib.Util.transform(vp.transform, it.transform);
              const size = Math.hypot(t[2], t[3]);
              if (!it.str.trim()) { if (prev) prev.pendingSpace = true; return; }
              if (size < 2) { prev = null; return; }
              const adv = Math.hypot(t[0], t[1]) || size;
              const dir = [t[0] / adv, t[1] / adv];
              const up = [t[2] / size, t[3] / size];
              const origin = [t[4], t[5]], w = it.width || 0;
              const angle = Math.round(Math.atan2(dir[1], dir[0]) * 180 / Math.PI * 10) / 10;
              let fo = null;
              try { if (page.commonObjs.has(it.fontName)) fo = page.commonObjs.get(it.fontName); } catch (_) {}
              const fname = (fo && (fo.name || fo.fallbackName)) || "";
              const low = fname.toLowerCase();
              const condensed = /condensed|narrow|oswald|bebas|anton/.test(low) ||
                (it.str.trim().length >= 4 && w > 0 && w / (it.str.trim().length * size) < 0.4);
              const family = (fo && fo.isMonospace) || /courier|mono|consolas/.test(low) ? "mono"
                : (fo && fo.isSerifFont) || /times|serif|georgia|garamond|cambria|palatino/.test(low) ? "serif"
                : condensed ? "condensed" : "sans";
              const dw = detectWeight(fname, fo);
              const weight = dw.weight;
              const bold = weight >= 600;
              const italic = !!(fo && fo.italic) || /italic|oblique/.test(low);
              const matchKey = matchFontKey(fname, family, condensed);
              if (prev && prev.fontName === it.fontName && Math.abs(prev.size - size) < 0.3 &&
                  Math.abs(prev.angle - angle) < 1) {
                const end = [prev.origin[0] + prev.dir[0] * prev.textWidth, prev.origin[1] + prev.dir[1] * prev.textWidth];
                const rel = [origin[0] - end[0], origin[1] - end[1]];
                const gap = rel[0] * dir[0] + rel[1] * dir[1];
                const perp = Math.abs(rel[0] * up[0] + rel[1] * up[1]);
                if (perp < 0.6 && gap > -1 && gap < size * 0.35) {
                  if ((gap > size * 0.12 || prev.pendingSpace) && !/\s$/.test(prev.text) && !/^\s/.test(it.str)) prev.text += " ";
                  prev.text += it.str; prev.textWidth += gap + w; prev.pendingSpace = false;
                  prev.bbox = bboxOf(prev.origin, prev.dir, prev.up, prev.textWidth, prev.size);
                  return;
                }
              }
              const seg = {
                id: "p" + src + "_" + out.length, text: it.str, fontName: it.fontName,
                bbox: bboxOf(origin, dir, up, w, size), origin, dir, up, angle, textWidth: w,
                size: Math.round(size * 100) / 100, font: cleanFontName(fname), family, is_bold: bold, is_italic: italic,
                weight, weightExplicit: dw.explicit, matchKey,
                color: 0, colorHex: "#000000", bg: "#ffffff", mode: "browser",
              };
              out.push(seg); prev = seg;
            });
          } catch (_) {}
          return out;
        }

        /* Segments to show for the current page, in DISPLAY points. */
        function segmentsForPage(pg) {
          if (pg.src === null) return [];
          return (S.browserSegs[pg.src] || []).map((seg) => ({ seg, mode: "browser", v: seg.bbox.slice() }));
        }

        /* ------------------------------------------------------------ OVERLAY */
        let itemsLayer = null;
        const px = (pt) => pt * S.scale + "px";

        function segBaseStyle(seg) {
          return { family: seg.family || "sans", bold: !!seg.is_bold, italic: !!seg.is_italic,
                   weight: seg.weight || (seg.is_bold ? 700 : 400),
                   matchKey: seg.matchKey || matchFontKey(seg.font || "", seg.family || "sans", seg.family === "condensed"),
                   origFont: seg.font || "", size: Number(seg.size) || 12, color: seg.colorHex || intToHex(seg.color) };
        }

        function paintSegText(host, text, st, v) {
          const f = fontStack(st.family, st.bold, st.italic, st);
          host.style.fontFamily = f.fontFamily; host.style.fontWeight = f.fontWeight; host.style.fontStyle = f.fontStyle;
          // Exact original size and thickness; never stretch or shrink.
          host.style.fontSize = st.size * S.scale + "px"; host.style.color = st.color;
          host.style.lineHeight = (v[3] - v[1]) * S.scale + "px";
          host.style.transform = "";
          host.textContent = text;
        }

        async function renderOverlay() {
          const pg = curPage();
          if (!pg) return;
          overlay.innerHTML = "";
          itemsLayer = document.createElement("div");
          itemsLayer.className = "items-layer";
          const { W, H } = baseDimsOf(pg);
          const Ws = W * S.scale, Hs = H * S.scale;
          itemsLayer.style.width = Ws + "px"; itemsLayer.style.height = Hs + "px";
          itemsLayer.style.transform =
            pg.rot === 90 ? "translate(" + Hs + "px,0) rotate(90deg)"
            : pg.rot === 180 ? "translate(" + Ws + "px," + Hs + "px) rotate(180deg)"
            : pg.rot === 270 ? "translate(0," + Ws + "px) rotate(270deg)" : "none";
          overlay.appendChild(itemsLayer);
          overlay.classList.toggle("show-seg", showSegToggle.checked);
          itemsLayer.classList.toggle("show-seg", showSegToggle.checked);
          const drawing = ["annotate", "whiteout", "shape", "link", "highlight", "underline", "strike", "redact"].includes(S.tool);
          overlay.classList.toggle("tool-draw", drawing);
          overlay.classList.toggle("tool-place", !drawing && !["select", "text"].includes(S.tool));

          const editable = S.tool === "select" || S.tool === "text";

          // text segments
          segmentsForPage(pg).forEach((r) => {
            const edit = S.edits[r.seg.id];
            if (!edit && !editable) return;
            addSegment(pg, r, edit, editable);
          });

          // added items
          pg.items.forEach((it) => itemsLayer.appendChild(buildItemEl(it)));
          if (S.poly && S.poly.pageId === pg.id && S.poly.pts.length) itemsLayer.appendChild(buildPolyPreview());
        }

        function addSegment(pg, r, edit, editable) {
          const [x0, y0, x1, y1] = r.v;
          const box = document.createElement("div");
          box.className = "seg" + (edit ? " edited" : "");
          box.dataset.color = r.seg.colorHex || ""; box.dataset.weight = String(r.seg.weight || "");
          box.dataset.font = r.seg.font || ""; box.dataset.stroke = String(r.seg.strokeRatio || "");
          box.style.left = px(x0); box.style.top = px(y0);
          box.style.width = Math.max(10, (x1 - x0) * S.scale) + "px"; box.style.height = Math.max(8, (y1 - y0) * S.scale) + "px";
          if (!editable) box.style.pointerEvents = "none";
          if (edit) {
            box.style.background = edit.bg || "#ffffff";
            const t = document.createElement("span");
            t.className = "seg-text";
            t.style.background = edit.bg || "#ffffff";
            paintSegText(t, edit.text, edit, r.v);
            if (edit.angle) {
              t.style.left = px(edit.origin[0] - x0); t.style.top = px(edit.origin[1] - edit.size - y0);
              t.style.transform = "rotate(" + edit.angle + "deg) " + (t.style.transform || "");
            }
            box.appendChild(t);
            const u = document.createElement("button");
            u.type = "button"; u.className = "seg-undo"; u.title = "Restore original text"; u.textContent = "↺";
            u.addEventListener("pointerdown", (e) => e.stopPropagation());
            u.addEventListener("click", (e) => { e.stopPropagation(); pushUndo(); delete S.edits[r.seg.id]; updateButtons(); renderOverlay(); });
            box.appendChild(u);
          }
          box.addEventListener("click", (e) => {
            if (!editable || multi || performance.now() < multiUntil) return;
            e.stopPropagation();
            openSegEditor(pg, r);
          });
          itemsLayer.appendChild(box);
        }

        /* ----------------------------------------------------- INLINE EDITOR */
        const WEIGHT_OPTIONS = { regular: 400, medium: 500, semibold: 600, bold: 700 };
        function readControls() {
          const w = toolFontWeight.value || "regular";
          const weight = WEIGHT_OPTIONS[w.replace("italic", "")] || 400;
          return { family: toolFontFamily.value || "sans", bold: weight >= 600, weight, italic: w.includes("italic"), size: Number(toolFontSize.value) || 12, color: toolColor.value || "#000000" };
        }
        function writeControls(st) {
          toolFontFamily.value = ["sans", "serif", "mono"].includes(st.family) ? st.family : "sans";
          const w = st.weight || (st.bold ? 700 : 400);
          const nearest = Object.keys(WEIGHT_OPTIONS).reduce((best, k) =>
            Math.abs(WEIGHT_OPTIONS[k] - w) < Math.abs(WEIGHT_OPTIONS[best] - w) ? k : best, "regular");
          toolFontWeight.value = nearest + (st.italic ? "italic" : "");
          toolFontSize.value = String(Math.round(st.size * 10) / 10); toolColor.value = st.color;
        }

        /* opts: {x,y,w,h,text,style,bg,multiline,onCommit(text,style),onCancel?} all positions in points */
        function openEditor(opts) {
          finishEditingSync();
          const coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
          /* Inline editor on every device (no bottom popup bar, per user
             request). On mobile the textarea itself is the tap target:
             >=44px tall via min-height/padding (matched font size is not
             distorted), visible outline, and NOTHING preventDefaults or
             stops propagation on the textarea, so a direct tap on the box
             natively focuses it and opens the keyboard even if the
             programmatic focus on segment tap did not. */
          const wrap = document.createElement("div");
          wrap.className = "seg-editor-wrap";
          wrap.style.left = px(opts.x); wrap.style.top = px(opts.y);
          const ed = document.createElement("textarea");
          ed.className = "seg-editor";
          ed.rows = 1;
          ed.spellcheck = false;
          ed.setAttribute("autocapitalize", "off");
          ed.setAttribute("autocomplete", "off");
          ed.setAttribute("aria-label", "Edit text");
          ed.value = opts.text || "";
          ed.style.width = Math.max(coarse ? 140 : 60, opts.w * S.scale + 12) + "px";
          ed.style.minHeight = Math.max(coarse ? 44 : 10, opts.h * S.scale) + "px";
          if (coarse) ed.style.padding = "10px 8px";
          ed.style.background = opts.bg || "#ffffff";
          const ok = document.createElement("button"); ok.type = "button"; ok.className = "ok"; ok.textContent = "\u2713 Done";
          const no = document.createElement("button"); no.type = "button"; no.textContent = "\u2715";
          no.setAttribute("aria-label", "Cancel editing");
          const bar = document.createElement("div");
          bar.className = "seg-editor-actions";
          bar.append(ok, no); wrap.append(bar, ed);
          itemsLayer.appendChild(wrap);

          const api = { el: ed, wrap, style: Object.assign({}, opts.style), done: false };
          function paint() {
            const f = fontStack(api.style.family, api.style.bold, api.style.italic, api.style);
            ed.style.fontFamily = f.fontFamily; ed.style.fontWeight = f.fontWeight; ed.style.fontStyle = f.fontStyle;
            ed.style.fontSize = api.style.size * S.scale + "px"; ed.style.color = api.style.color;
            ed.style.lineHeight = opts.multiline ? "1.2" : Math.max(opts.h, api.style.size * 1.15) * S.scale + "px";
          }
          api.setStyle = (patch) => { Object.assign(api.style, patch); paint(); };
          api.text = () => {
            let t = ed.value.replace(/\u00a0/g, " ").replace(/\r/g, "");
            if (!opts.multiline) t = t.replace(/\n+/g, " ");
            else t = t.replace(/\n+$/g, "");
            return t;
          };
          api.commit = () => {
            if (api.done) return; api.done = true;
            const t = api.text(); wrap.remove(); S.editor = null;
            opts.onCommit(t, Object.assign({}, api.style));
          };
          api.cancel = () => {
            if (api.done) return; api.done = true;
            wrap.remove(); S.editor = null;
            if (opts.onCancel) opts.onCancel();
          };
          paint();
          const grow = () => {
            ed.style.height = "auto";
            ed.style.height = Math.max(coarse ? 44 : 10, ed.scrollHeight) + "px";
            try {
              const ctx = canvas.getContext("2d");
              ctx.font = ed.style.fontWeight + " " + ed.style.fontSize + " " + ed.style.fontFamily;
              const w = Math.max(coarse ? 140 : 60, opts.w * S.scale + 12, ctx.measureText(ed.value || " ").width + (coarse ? 24 : 16));
              ed.style.width = Math.min(w, Math.max(160, window.innerWidth - 24)) + "px";
            } catch (_) {}
          };
          ed.addEventListener("input", () => {
            if (!opts.multiline && /\n/.test(ed.value)) ed.value = ed.value.replace(/\n+/g, " ");
            grow();
          });
          /* Done/Cancel commit on pointerdown (tap may blur first); click fallback. */
          ok.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); api.commit(); });
          no.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); api.cancel(); });
          ok.addEventListener("click", (e) => { e.stopPropagation(); api.commit(); });
          no.addEventListener("click", (e) => { e.stopPropagation(); api.cancel(); });
          /* Keep page handlers from treating editor taps as blank-page taps,
             but never intercept taps on the textarea itself: they must reach
             it natively so the keyboard opens. No blur-commit anywhere, so
             panning/scrolling/keyboard resize never destroys the edit. */
          wrap.addEventListener("pointerdown", (e) => { if (e.target !== ed) e.stopPropagation(); });
          wrap.addEventListener("click", (e) => { if (e.target !== ed) e.stopPropagation(); });
          ed.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Escape") { e.preventDefault(); api.cancel(); }
            else if (e.key === "Enter" && (!opts.multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); api.commit(); }
          });
          S.editor = api;
          writeControls(api.style);
          /* Keep Done/Cancel on screen: below editor if no room above,
             shifted left near right edge. No scrollIntoView after focus
             (smooth scrolling can dismiss the mobile keyboard). */
          try {
            const r = wrap.getBoundingClientRect();
            const stageR = stage.getBoundingClientRect();
            if (r.top - stageR.top < 64 || r.top < 72) {
              bar.style.bottom = "auto"; bar.style.top = "100%"; bar.style.marginBottom = "0"; bar.style.marginTop = "6px";
            }
            if (r.left + 180 > window.innerWidth) bar.style.left = Math.max(-r.left + 8, window.innerWidth - 188 - r.left) + "px";
          } catch (_) {}
          grow();
          /* Synchronous focus inside the segment-tap handler (best effort
             for auto-keyboard); direct tap on the box is the native path. */
          ed.focus({ preventScroll: true });
          try { ed.select(); } catch (_) {}
          return api;
        }
        function finishEditingSync() { if (S.editor) S.editor.commit(); }
        async function finishEditing() { finishEditingSync(); }

        function openSegEditor(pg, r) {
          const seg = r.seg;
          const base = segBaseStyle(seg);
          const ed = S.edits[seg.id];
          const st = ed ? Object.assign({}, base, ed) : base;
          const [x0, y0, x1, y1] = r.v;
          const bg = ed ? ed.bg : (seg.bg || sampleBg(x0, y0, x1 - x0, y1 - y0));
          openEditor({
            x: x0, y: y0, w: x1 - x0, h: y1 - y0, text: ed ? ed.text : seg.text, style: st, bg, multiline: false,
            onCommit: (text, style) => {
              const fontChanged = style.family !== base.family || (style.matchKey || "") !== (base.matchKey || "") ||
                (style.weight || 400) !== (base.weight || 400) || style.italic !== base.italic;
              const changed = text !== seg.text || fontChanged || Math.abs(style.size - base.size) > 0.01 || style.color !== base.color;
              if (!changed && !ed) { renderOverlay(); return; }
              pushUndo();
              if (!changed) delete S.edits[seg.id];
              else S.edits[seg.id] = {
                id: seg.id, src: pg.src, mode: r.mode, text, family: style.family, bold: (style.weight || 400) >= 600, italic: style.italic,
                weight: style.weight || (style.bold ? 700 : 400), matchKey: style.matchKey || base.matchKey, origFont: base.origFont || seg.font || "",
                size: style.size, color: style.color, bg, fontChanged,
                bbox: seg.bbox, origin: seg.origin, orig_text: seg.text, font: seg.font || "",
                dims: Object.assign({}, baseDimsOf(pg)), pageRotation: S.pageRot[pg.src] || 0, angle: seg.angle || 0, textWidth: seg.textWidth || (x1 - x0),
                view: r.v, view_origin: [seg.origin[0] + (r.v[0] - seg.bbox[0]), seg.origin[1] + (r.v[1] - seg.bbox[1])],
              };
              updateButtons();
              renderOverlay();
              say(Object.keys(S.edits).length + " text edit(s) queued. Tap Apply changes to save.");
            },
            onCancel: () => renderOverlay(),
          });
        }

        // style controls act on whatever is being edited / selected
        function onStyleControl() {
          const st = readControls();
          const applyTo = (cur) => {
            const patch = { size: st.size, color: st.color, italic: st.italic };
            const curGeneric = ["sans", "serif", "mono"].includes(cur.family) ? cur.family : "sans";
            if (st.family !== curGeneric) { patch.family = st.family; patch.matchKey = genericMatchKey(st.family); }
            const curW = cur.weight || (cur.bold ? 700 : 400);
            /* Patch weight only if the current weight is one the
               dropdown can represent; otherwise a size/colour tweak
               would silently flatten e.g. 800 -> 700. */
            if (st.weight !== curW && Object.values(WEIGHT_OPTIONS).includes(curW)) { patch.bold = st.bold; patch.weight = st.weight; }
            return patch;
          };
          if (S.editor) { S.editor.setStyle(applyTo(S.editor.style)); return; }
          const it = selectedItem();
          if (it && it.type === "text") {
            pushUndo(); Object.assign(it, applyTo(it)); renderOverlay();
          } else if (it && it.type === "markup") { pushUndo(); it.color = st.color; renderOverlay(); }
        }
        [toolFontFamily, toolFontWeight, toolFontSize, toolColor].forEach((c) => { c.addEventListener("input", onStyleControl); c.addEventListener("change", onStyleControl); });
        showSegToggle.addEventListener("change", () => renderOverlay());

        /* ------------------------------------------------------ SHAPE STYLE */
        function readShapeStyle() {
          return {
            color: toolShapeBorderColor.value || "#e11d48",
            borderWidth: clamp(Number(toolShapeBorderWidth.value) || 0, 0, 20),
            fill: !!toolShapeFill.checked,
            fillColor: toolShapeFillColor.value || "#facc15",
            opacity: clamp((Number(toolShapeOpacity.value) || 0) / 100, 0, 1),
          };
        }
        function writeShapeStyle(it) {
          toolShapeBorderColor.value = it.color || "#e11d48";
          toolShapeBorderWidth.value = String(it.borderWidth != null ? it.borderWidth : 2.5);
          toolShapeFill.checked = it.fill !== false;
          toolShapeFillColor.value = it.fillColor || "#facc15";
          const pct = Math.round((it.opacity != null ? it.opacity : 0.45) * 100);
          toolShapeOpacity.value = String(pct); toolShapeOpacityLabel.textContent = pct + "%";
          if (it.shape) toolShapeType.value = it.shape;
        }
        function onShapeControl() {
          toolShapeOpacityLabel.textContent = toolShapeOpacity.value + "%";
          const it = selectedItem();
          if (it && it.type === "shape") { pushUndo(); Object.assign(it, readShapeStyle()); renderOverlay(); }
        }
        [toolShapeBorderColor, toolShapeBorderWidth, toolShapeFill, toolShapeFillColor, toolShapeOpacity]
          .forEach((c) => { c.addEventListener("input", onShapeControl); c.addEventListener("change", onShapeControl); });
        toolShapeType.addEventListener("change", () => {
          /* Switching shape type starts a new shape: deselect the old one
             so changing fill/border for the next shape does not recolour it. */
          S.selected = null; if (S.pages.length) renderOverlay();
          if (toolShapeType.value !== "polygon") cancelPolygon();
          say(toolShapeType.value === "polygon"
            ? "Polygon: click each corner on the page, then Finish polygon (or double-click / Enter). Esc cancels."
            : "Drag on the page to draw the shape.");
        });
        toolAnnotateColor.addEventListener("input", () => {
          const it = selectedItem();
          if (it && (it.type === "markup" || it.type === "stroke")) { pushUndo(); it.color = toolAnnotateColor.value; renderOverlay(); }
        });

        /* Polygon in progress: points in page points, previewed live. */
        function buildPolyPreview() {
          const st = readShapeStyle();
          const { W, H } = baseDimsOf(curPage());
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("class", "poly-preview");
          svg.setAttribute("width", String(W * S.scale)); svg.setAttribute("height", String(H * S.scale));
          svg.setAttribute("viewBox", "0 0 " + W + " " + H);
          const pts = S.poly.pts;
          const shape = document.createElementNS("http://www.w3.org/2000/svg", pts.length > 2 ? "polygon" : "polyline");
          shape.setAttribute("points", pts.map((q) => q[0] + "," + q[1]).join(" "));
          shape.setAttribute("fill", st.fill && pts.length > 2 ? st.fillColor : "none");
          shape.setAttribute("fill-opacity", String(st.opacity));
          shape.setAttribute("stroke", st.color); shape.setAttribute("stroke-width", String(Math.max(st.borderWidth, 1)));
          shape.setAttribute("stroke-linejoin", "round");
          svg.appendChild(shape);
          pts.forEach((q, i) => {
            const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            c.setAttribute("cx", q[0]); c.setAttribute("cy", q[1]); c.setAttribute("r", String(5 / S.scale));
            c.setAttribute("fill", i === 0 ? "#16a34a" : "#ffffff"); c.setAttribute("stroke", st.color);
            c.setAttribute("stroke-width", String(1.5 / S.scale));
            svg.appendChild(c);
          });
          return svg;
        }
        function updatePolygonUi() {
          const active = !!(S.poly && S.poly.pts.length);
          finishPolygonBtn.style.display = active ? "" : "none";
          finishPolygonBtn.textContent = active ? "✓ Finish polygon (" + S.poly.pts.length + " pts)" : "✓ Finish polygon";
        }
        function cancelPolygon() { if (S.poly) { S.poly = null; updatePolygonUi(); if (S.pages.length) renderOverlay(); } }
        function finishPolygon() {
          if (!S.poly) return;
          // drop near-duplicate points (e.g. the extra click of a double-click)
          const pts = [];
          for (const q of S.poly.pts) {
            const last = pts[pts.length - 1];
            if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 2) pts.push(q);
          }
          if (pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 4) pts.pop();
          S.poly = null; updatePolygonUi();
          if (pts.length < 3) { say("Polygon needs at least 3 points — cancelled."); renderOverlay(); return; }
          const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
          const x = Math.min(...xs), y = Math.min(...ys);
          const w = Math.max(1, Math.max(...xs) - x), h = Math.max(1, Math.max(...ys) - y);
          addItem(Object.assign({ id: uid("it"), type: "shape", shape: "polygon", x, y, w, h,
            pts: pts.map((q) => [(q[0] - x) / w, (q[1] - y) / h]) }, readShapeStyle()));
          say("Polygon added. Drag to move, corner to resize, style it in the Shapes menu.");
        }
        finishPolygonBtn.addEventListener("click", finishPolygon);

        /* --------------------------------------------------------- ADDED ITEMS */
        function selectedItem() { return curPage() && curPage().items.find((i) => i.id === S.selected); }
        const RESIZABLE = ["image", "sign", "shape", "whiteout", "link", "form", "markup", "redact"];

        function buildItemEl(it) {
          const el = document.createElement("div");
          el.className = "doc-item" + (it.id === S.selected ? " selected" : "");
          el.dataset.id = it.id;
          el.style.left = px(it.x); el.style.top = px(it.y);

          if (it.type === "text") {
            const f = fontStack(it.family, it.bold, it.italic, it);
            el.style.fontFamily = f.fontFamily; el.style.fontWeight = f.fontWeight; el.style.fontStyle = f.fontStyle;
            el.style.fontSize = it.size * S.scale + "px"; el.style.color = it.color;
            el.style.lineHeight = "1.2"; el.style.whiteSpace = "pre"; el.style.cursor = "move";
            el.textContent = it.text;
          } else {
            el.style.width = px(it.w); el.style.height = px(it.h); el.style.cursor = "move";
            if (it.type === "image" || it.type === "sign") {
              const im = document.createElement("img");
              im.src = (S.assets[it.asset] || {}).src || ""; im.draggable = false;
              im.style.cssText = "width:100%;height:100%;display:block;pointer-events:none;";
              el.appendChild(im);
            } else if (it.type === "shape") {
              /* Unified SVG in page points: stroke width is in points and
                 scales naturally with zoom (the old line used a 100x100
                 viewBox + non-scaling-stroke + scale-multiplied width,
                 which changed thickness with zoom). */
              const bw = it.borderWidth != null ? it.borderWidth : 2.5;
              const fill = it.fill === false ? "none" : (it.fillColor || "#facc15");
              const fo = it.opacity != null ? it.opacity : 0.45;
              const w = Math.max(it.w, 0.01), h = Math.max(it.h, 0.01), inset = bw / 2;
              let inner = "";
              if (it.shape === "line") {
                inner = '<line x1="0" y1="' + (it.dir === "up" ? h : 0) + '" x2="' + w + '" y2="' + (it.dir === "up" ? 0 : h) +
                  '" stroke="' + it.color + '" stroke-width="' + Math.max(bw, 0.5) + '" stroke-opacity="' + (it.fill === false ? 1 : Math.max(fo, 0.15)) + '" stroke-linecap="round"/>';
              } else if (it.shape === "circle") {
                inner = '<ellipse cx="' + w / 2 + '" cy="' + h / 2 + '" rx="' + Math.max(w / 2 - inset, 0.1) + '" ry="' + Math.max(h / 2 - inset, 0.1) +
                  '" fill="' + fill + '" fill-opacity="' + fo + '" stroke="' + it.color + '" stroke-width="' + bw + '"/>';
              } else if (it.shape === "polygon" && it.pts && it.pts.length > 2) {
                inner = '<polygon points="' + it.pts.map((q) => q[0] * w + "," + q[1] * h).join(" ") +
                  '" fill="' + fill + '" fill-opacity="' + fo + '" stroke="' + it.color + '" stroke-width="' + bw + '" stroke-linejoin="round"/>';
              } else {
                inner = '<rect x="' + inset + '" y="' + inset + '" width="' + Math.max(w - bw, 0.1) + '" height="' + Math.max(h - bw, 0.1) +
                  '" fill="' + fill + '" fill-opacity="' + fo + '" stroke="' + it.color + '" stroke-width="' + bw + '"/>';
              }
              el.innerHTML = '<svg class="shape-svg" viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none">' + inner + "</svg>";
            } else if (it.type === "whiteout") {
              el.style.background = it.color || "#ffffff";
            } else if (it.type === "markup") {
              el.className += " markup-" + it.kind; el.style.color = it.color || "#eab308";
              if (it.kind === "highlight") el.style.background = (it.color || "#facc15") + "66";
            } else if (it.type === "redact") {
              el.className += " redact-box"; el.textContent = "REDACT";
            } else if (it.type === "link") {
              el.style.border = "1.5px dashed #2563eb"; el.style.background = "rgba(37,99,235,.10)";
              el.style.fontSize = "11px"; el.style.color = "#1d4ed8"; el.style.overflow = "hidden"; el.style.padding = "1px 4px";
              el.textContent = "🔗 " + it.url;
            } else if (it.type === "form") {
              el.style.border = "1.5px solid #475569"; el.style.background = "#ffffff"; el.style.fontSize = "12px"; el.style.padding = "1px 4px"; el.style.overflow = "hidden";
              el.textContent = it.formType === "checkbox" ? "☐" : it.value || "";
              if (it.formType === "checkbox") { el.style.textAlign = "center"; el.style.lineHeight = px(it.h); }
            } else if (it.type === "stroke") {
              el.innerHTML = '<svg width="100%" height="100%" viewBox="0 0 ' + it.w + " " + it.h + '" preserveAspectRatio="none" style="overflow:visible;pointer-events:none"><polyline fill="none" stroke="' + it.color +
                '" stroke-width="' + it.width + '" stroke-linecap="round" stroke-linejoin="round" points="' +
                it.pts.map((p) => p[0] + "," + p[1]).join(" ") + '"/></svg>';
            }
          }

          const del = document.createElement("button");
          del.type = "button"; del.className = "doc-item-delete"; del.textContent = "×";
          del.addEventListener("pointerdown", (e) => e.stopPropagation());
          del.addEventListener("click", (e) => { e.stopPropagation(); removeItem(it.id); });
          el.appendChild(del);

          let handle = null;
          if (RESIZABLE.includes(it.type)) {
            handle = document.createElement("div"); handle.className = "resize-handle"; el.appendChild(handle);
            handle.addEventListener("pointerdown", (e) => startResize(e, it, el, handle));
          }

          el.addEventListener("pointerdown", (e) => {
            if (e.target === del || e.target === handle) return;
            if (S.tool !== "select" && S.tool !== it.type && !(S.tool === "text" && it.type === "text")) return;
            e.stopPropagation();
            finishEditingSync();
            const wasSelected = S.selected === it.id;
            S.selected = it.id; S.selectedImg = null;
            itemsLayer.querySelectorAll(".doc-item.selected").forEach((n) => n.classList.remove("selected"));
            el.classList.add("selected");
            if (it.type === "text") writeControls({ family: it.family, bold: it.bold, italic: it.italic, size: it.size, color: it.color });
            if (it.type === "shape") writeShapeStyle(it);
            if (it.type === "markup" || it.type === "stroke") toolAnnotateColor.value = it.color || "#ef4444";
            const start = { x: e.clientX, y: e.clientY }; const o = { x: it.x, y: it.y }; let moved = false, pushed = false;
            el.setPointerCapture(e.pointerId);
            const mv = (ev) => {
              const dist = Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y);
              if (dist > 4) moved = true;
              if (!moved) return;
              if (!pushed) { pushUndo(); pushed = true; }
              const d = deltaToBase(ev.clientX - start.x, ev.clientY - start.y);
              it.x = o.x + d.x; it.y = o.y + d.y;
              el.style.left = px(it.x); el.style.top = px(it.y);
            };
            const up = () => {
              el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up);
              if (!moved && wasSelected && it.type === "text" && e.pointerType !== "mouse") editTextItem(it);
            };
            el.addEventListener("pointermove", mv); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
          });
          el.addEventListener("dblclick", (e) => { if (it.type === "text") { e.stopPropagation(); editTextItem(it); } });
          return el;
        }

        function startResize(e, it, el, handle) {
          e.stopPropagation(); e.preventDefault();
          finishEditingSync();
          const start = { x: e.clientX, y: e.clientY }; const o = { w: it.w, h: it.h };
          const keep = it.type === "image" || it.type === "sign"; const ratio = o.w / Math.max(1, o.h);
          pushUndo();
          handle.setPointerCapture(e.pointerId);
          const mv = (ev) => {
            const d = deltaToBase(ev.clientX - start.x, ev.clientY - start.y);
            let w = Math.max(6, o.w + d.x), h = Math.max(6, o.h + d.y);
            if (keep) h = w / ratio;
            it.w = w; it.h = h; el.style.width = px(w); el.style.height = px(h);
          };
          const up = () => { handle.removeEventListener("pointermove", mv); handle.removeEventListener("pointerup", up); renderOverlay(); };
          handle.addEventListener("pointermove", mv); handle.addEventListener("pointerup", up);
        }

        function removeItem(id) {
          pushUndo();
          const pg = curPage(); pg.items = pg.items.filter((i) => i.id !== id);
          if (S.selected === id) S.selected = null;
          renderOverlay();
        }

        function editTextItem(it) {
          openEditor({
            x: it.x, y: it.y, w: Math.max(40, it.size * 4), h: it.size * 1.2, text: it.text,
            style: { family: it.family, bold: it.bold, italic: it.italic, size: it.size, color: it.color }, bg: "rgba(255,255,255,.85)", multiline: true,
            onCommit: (text, st) => {
              pushUndo();
              if (!text.trim()) { curPage().items = curPage().items.filter((i) => i.id !== it.id); }
              else Object.assign(it, { text, family: st.family, bold: st.bold, italic: st.italic, size: st.size, color: st.color });
              renderOverlay();
            },
            onCancel: () => renderOverlay(),
          });
          // hide the item itself while editing
          const el = itemsLayer.querySelector('[data-id="' + it.id + '"]'); if (el) el.style.visibility = "hidden";
        }

        function duplicateSelected() {
          const it = selectedItem(); if (!it) { say("Select an added item first, then duplicate it."); return; }
          const copy = JSON.parse(JSON.stringify(it));
          copy.id = uid("it"); copy.x += 14; copy.y += 14;
          addItem(copy); say("Item duplicated.");
        }
        document.querySelectorAll(".duplicateItemBtn").forEach((b) => b.addEventListener("click", duplicateSelected));

        function addItem(it) {
          pushUndo();
          curPage().items.push(it);
          S.selected = it.id; S.selectedImg = null;
          renderOverlay();
        }

        /* image assets */
        function readImageAsset(file) {
          return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onerror = () => reject(new Error("Could not read the image."));
            r.onload = () => {
              const img = new Image();
              img.onerror = () => reject(new Error("Unsupported image format."));
              img.onload = () => {
                let src = r.result, mime = file.type;
                if (mime !== "image/png" && mime !== "image/jpeg") { // webp / gif / etc -> png
                  const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
                  c.getContext("2d").drawImage(img, 0, 0); src = c.toDataURL("image/png"); mime = "image/png";
                }
                const id = uid("a"); S.assets[id] = { src, mime, w: img.naturalWidth, h: img.naturalHeight };
                resolve(id);
              };
              img.src = r.result;
            };
            r.readAsDataURL(file);
          });
        }

        imgInput.addEventListener("change", async () => {
          const f = imgInput.files && imgInput.files[0];
          if (!f) return;
          try { S.pendingImage = await readImageAsset(f); say("Image '" + f.name + "' ready. Tap the page where it should go."); }
          catch (e) { say(String(e.message || e)); }
        });

        function placeAsset(type, aid, p, width) {
          const a = S.assets[aid]; const w = width, h = width * (a.h / Math.max(1, a.w));
          addItem({ id: uid("it"), type, x: p.x - w / 2, y: p.y - h / 2, w, h, asset: aid });
        }

        /* ----------------------------------------- POINTER: blank-page actions */
        function isBlank(e) { return e.target === overlay || e.target === itemsLayer; }

        /* Taps are decided on pointer RELEASE: one finger, short, no movement, and no second
           finger at any point. A pinch-zoom therefore never adds text / signatures / etc. */
        const ptrs = new Set();
        let multi = false, multiUntil = 0, tap = null;

        overlay.addEventListener("pointerdown", (e) => {
          ptrs.add(e.pointerId);
          if (ptrs.size > 1) { multi = true; tap = null; return; } // second finger = pinch
          multi = false;
          if (!S.pages.length) { tap = null; return; }
          const drawingTool = ["annotate", "whiteout", "shape", "link", "highlight", "underline", "strike", "redact"].includes(S.tool);
          if (!drawingTool && !isBlank(e)) { tap = null; return; }
          if (drawingTool && e.target.closest && e.target.closest("button, .seg-editor-wrap")) { tap = null; return; }
          if (drawingTool) {
            finishEditingSync();
            const p = evToPt(e);
            if (S.tool === "shape" && toolShapeType.value === "polygon") {
              if (!S.poly || S.poly.pageId !== curPage().id) S.poly = { pageId: curPage().id, pts: [] };
              const last = S.poly.pts[S.poly.pts.length - 1];
              if (!last || Math.hypot(p.x - last[0], p.y - last[1]) > 2) S.poly.pts.push([p.x, p.y]);
              updatePolygonUi(); renderOverlay();
              say("Polygon: " + S.poly.pts.length + " point(s). Click more corners, then Finish polygon / double-click / Enter.");
            }
            else if (S.tool === "annotate") startStroke(e, p); else startDragCreate(e, p, S.tool);
            tap = null; return;
          }
          tap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
        });
        overlay.addEventListener("pointermove", (e) => {
          if (tap && e.pointerId === tap.id && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) tap.moved = true;
        });
        function endPointer(e, released) {
          ptrs.delete(e.pointerId);
          if (ptrs.size === 0 && multi) multiUntil = performance.now() + 450;
          if (!tap || e.pointerId !== tap.id) return;
          const t = tap; tap = null;
          const now = performance.now();
          if (!released || multi || t.moved || now < multiUntil || now - t.t > 700) return;
          doTap(evToPt(e));
        }
        overlay.addEventListener("dblclick", (e) => {
          if (S.tool === "shape" && toolShapeType.value === "polygon" && S.poly) { e.preventDefault(); finishPolygon(); }
        });
        overlay.addEventListener("pointerup", (e) => endPointer(e, true));
        overlay.addEventListener("pointercancel", (e) => endPointer(e, false));

        function doTap(p) {
          const tool = S.tool;
          /* A short tap on blank space commits any open edit; panning or
             scrolling (moved pointer) never reaches here, so the edit and
             keyboard survive while the user repositions the page. */
          if (tool !== "text") finishEditingSync();
          if (tool === "select") { S.selected = null; renderOverlay(); return; }
          if (tool === "text") { newTextAt(p); return; }
          if (tool === "image") {
            if (!S.pendingImage) { imgInput.value = ""; imgInput.click(); return; }
            placeAsset("image", S.pendingImage, p, 140); return;
          }
          if (tool === "sign") {
            if (!S.signature) { sigModal.classList.add("open"); return; }
            placeAsset("sign", S.signature, p, 150); return;
          }
          if (tool === "form") {
            const type = toolFormType.value || "text";
            addItem(type === "checkbox"
              ? { id: uid("it"), type: "form", formType: "checkbox", x: p.x - 8, y: p.y - 8, w: 16, h: 16, value: "" }
              : { id: uid("it"), type: "form", formType: "text", x: p.x, y: p.y - 11, w: 150, h: 22, value: toolFormValue.value || "" });
            say("Fillable " + (type === "checkbox" ? "checkbox" : "text field") + " placed. It will be typeable/tickable in the downloaded PDF.");
          }
        }

        function newTextAt(p) {
          const st = readControls();
          openEditor({
            x: p.x, y: p.y - st.size * 0.6, w: 60, h: st.size * 1.2, text: "", style: st, bg: "rgba(255,255,255,.9)", multiline: true,
            onCommit: (text, style) => {
              if (!text.trim()) { renderOverlay(); return; }
              addItem({ id: uid("it"), type: "text", x: p.x, y: p.y - style.size * 0.6, text, family: style.family, bold: style.bold, weight: style.weight, matchKey: genericMatchKey(style.family), italic: style.italic, size: style.size, color: style.color });
            },
            onCancel: () => renderOverlay(),
          });
          say("Type your text, then tap Done (Ctrl+Enter also works).");
        }

        function startDragCreate(e, p0, tool) {
          overlay.setPointerCapture(e.pointerId);
          const prev = document.createElement("div"); prev.className = "drag-preview"; itemsLayer.appendChild(prev);
          let p1 = p0;
          const box = () => ({ x: Math.min(p0.x, p1.x), y: Math.min(p0.y, p1.y), w: Math.abs(p1.x - p0.x), h: Math.abs(p1.y - p0.y) });
          const mv = (ev) => {
            if (multi) return;
            p1 = evToPt(ev); const b = box();
            prev.style.left = px(b.x); prev.style.top = px(b.y); prev.style.width = px(b.w); prev.style.height = px(b.h);
          };
          const up = () => {
            overlay.removeEventListener("pointermove", mv); overlay.removeEventListener("pointerup", up); overlay.removeEventListener("pointercancel", up);
            prev.remove();
            if (multi || performance.now() < multiUntil) return; // pinch, not a drawing
            let b = box(); const tiny = b.w < 6 && b.h < 6;
            const color = toolAnnotateColor.value || "#ef4444";
            if (["highlight", "underline", "strike"].includes(tool)) {
              if (tiny) b = { x: p0.x, y: p0.y - 8, w: 120, h: 16 };
              addItem({ id: uid("it"), type: "markup", kind: tool, x: b.x, y: b.y, w: Math.max(b.w, 4), h: Math.max(b.h, 6), color: tool === "highlight" ? "#facc15" : color });
            } else if (tool === "redact") {
              if (tiny) b = { x: p0.x - 50, y: p0.y - 9, w: 100, h: 18 };
              addItem({ id: uid("it"), type: "redact", x: b.x, y: b.y, w: b.w, h: b.h, dims: Object.assign({}, baseDimsOf(curPage())), pageRotation: S.pageRot[curPage().src] || 0 });
              say("Redaction queued — content underneath is permanently removed when you tap Apply changes (not just covered). Drag the box to adjust it first if needed.");
            } else if (tool === "whiteout") {
              if (tiny) b = { x: p0.x - 50, y: p0.y - 9, w: 100, h: 18 };
              addItem({ id: uid("it"), type: "whiteout", x: b.x, y: b.y, w: b.w, h: b.h, color: sampleBg(b.x, b.y, b.w, b.h) });
            } else if (tool === "link") {
              if (tiny) b = { x: p0.x, y: p0.y - 9, w: 120, h: 18 };
              addItem({ id: uid("it"), type: "link", x: b.x, y: b.y, w: b.w, h: b.h, url: (toolLinkInput.value || "").trim() || "https://example.com" });
            } else {
              const shape = toolShapeType.value || "rect";
              if (tiny) b = shape === "line" ? { x: p0.x, y: p0.y, w: 110, h: 0.01 } : { x: p0.x, y: p0.y, w: 110, h: 64 };
              const dir = (p1.x - p0.x) * (p1.y - p0.y) >= 0 ? "down" : "up";
              addItem(Object.assign({ id: uid("it"), type: "shape", shape, x: b.x, y: b.y, w: Math.max(b.w, 0.01), h: Math.max(b.h, 0.01), dir }, readShapeStyle()));
            }
          };
          overlay.addEventListener("pointermove", mv); overlay.addEventListener("pointerup", up); overlay.addEventListener("pointercancel", up);
        }

        function startStroke(e, p0) {
          overlay.setPointerCapture(e.pointerId);
          const color = toolAnnotateColor.value || "#ef4444";
          const pts = [[p0.x, p0.y]];
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("width", itemsLayer.style.width); svg.setAttribute("height", itemsLayer.style.height);
          svg.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
          const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
          pl.setAttribute("fill", "none"); pl.setAttribute("stroke", color); pl.setAttribute("stroke-width", String(2.5 * S.scale)); pl.setAttribute("stroke-linecap", "round"); pl.setAttribute("stroke-linejoin", "round");
          svg.appendChild(pl); itemsLayer.appendChild(svg);
          const draw = () => pl.setAttribute("points", pts.map((q) => q[0] * S.scale + "," + q[1] * S.scale).join(" "));
          const mv = (ev) => { if (multi) return; const p = evToPt(ev); pts.push([p.x, p.y]); draw(); };
          const up = () => {
            overlay.removeEventListener("pointermove", mv); overlay.removeEventListener("pointerup", up); overlay.removeEventListener("pointercancel", up);
            svg.remove();
            if (multi || performance.now() < multiUntil || pts.length < 2) return;
            const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
            const minX = Math.min(...xs), minY = Math.min(...ys);
            const w = Math.max(...xs) - minX, h = Math.max(...ys) - minY;
            addItem({ id: uid("it"), type: "stroke", x: minX, y: minY, w: Math.max(w, 0.5), h: Math.max(h, 0.5), pts: pts.map((q) => [q[0] - minX, q[1] - minY]), color, width: 2.5 });
          };
          overlay.addEventListener("pointermove", mv); overlay.addEventListener("pointerup", up); overlay.addEventListener("pointercancel", up);
        }

        /* keyboard */
        document.addEventListener("keydown", (e) => {
          const mod = e.ctrlKey || e.metaKey;
          if (mod && e.key.toLowerCase() === "f" && S.pages.length) {
            e.preventDefault(); findBar.style.display = "flex"; findQueryInput.focus(); findQueryInput.select(); return;
          }
          if (mod && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "0") && S.pages.length) {
            e.preventDefault(); // zoom the PDF, never the whole browser
            applyZoom(e.key === "0" ? 1 : S.zoom + (e.key === "-" ? -0.2 : 0.2)); return;
          }
          if (e.key === "Escape" && S.editor) { e.preventDefault(); S.editor.cancel(); return; }
          if (S.poly && e.key === "Enter") { e.preventDefault(); finishPolygon(); return; }
          if (S.poly && e.key === "Escape") { e.preventDefault(); cancelPolygon(); say("Polygon cancelled."); return; }
          if (S.editor || /INPUT|SELECT|TEXTAREA/.test((e.target && e.target.tagName) || "")) return;
          if ((e.key === "Delete" || e.key === "Backspace") && S.selected) { e.preventDefault(); removeItem(S.selected); }
          else if (mod && e.key.toLowerCase() === "z" && e.shiftKey) { e.preventDefault(); redo(); }
          else if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
          else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
          else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); duplicateSelected(); }
          else if (e.key === "+" || e.key === "=") applyZoom(S.zoom + 0.2);
          else if (e.key === "-") applyZoom(S.zoom - 0.2);
          else if (e.key === "0") applyZoom(1);
          else if (e.key === "PageDown") goto(S.cur + 1);
          else if (e.key === "PageUp") goto(S.cur - 1);
        });

        /* ----------------------------------------------------------- TOOLBAR
           One menu button per category; clicking it shows ONLY that
           category's options panel. Annotate's sub-tools (Draw /
           Highlight / Underline / Strikethrough / Whiteout / Redact)
           live inside the Annotate panel. */
        const TOOL_CATEGORY = { select: "select", text: "text", link: "link", form: "form", image: "image",
          sign: "sign", shape: "shape", annotate: "annotate", whiteout: "annotate", highlight: "annotate",
          underline: "annotate", strike: "annotate", redact: "annotate" };
        async function setTool(tool) {
          await finishEditing();
          if (tool === "undo") { await undo(); return; }
          if (tool === "redo") { await redo(); return; }
          if (tool === "find") {
            findBar.style.display = findBar.style.display === "none" ? "flex" : "none";
            if (findBar.style.display === "flex") findQueryInput.focus();
            return;
          }
          if (tool !== "shape") cancelPolygon();
          if (tool === "image" && !S.pendingImage) { imgInput.value = ""; imgInput.click(); }
          S.tool = tool;
          const cat = TOOL_CATEGORY[tool] || "select";
          document.querySelectorAll("[data-category]").forEach((b) => b.classList.toggle("active", b.dataset.category === cat));
          document.querySelectorAll("[data-panel]").forEach((el) => el.classList.toggle("active", el.dataset.panel === cat));
          document.querySelectorAll("[data-subtool]").forEach((b) => b.classList.toggle("active", b.dataset.subtool === tool));
          const labels = {
            select: "Select / Move (tap text to edit it)", text: "Text (tap existing text to edit, or empty space to add)",
            link: "Links (drag a box)", form: "Forms (tap to place a fillable field)", image: "Images (tap to place)", sign: "Sign (tap to place)",
            shape: "Shapes (drag to draw; Polygon = click points)", annotate: "Annotate (draw freehand)", whiteout: "Whiteout (drag over content to hide it)",
            highlight: "Highlight (drag over text)", underline: "Underline (drag under text)", strike: "Strikethrough (drag over text)",
            redact: "Redact (drag over content to permanently remove it)",
          };
          activeToolHint.textContent = "Active: " + (labels[tool] || tool);
          const hints = {
            whiteout: "Whiteout only hides content visually — it is still in the file. Use Redact to really remove content.",
            redact: "Redact: drag a box over content. On Apply changes the text/images underneath are permanently removed from the file, then a black box is drawn. Check the box covers everything before applying.",
            form: "Forms adds fillable fields other people can type / tick in after downloading. Tap the page to place one.",
            shape: toolShapeType.value === "polygon" ? "Polygon: click each corner to map a complex area, then Finish polygon / double-click / Enter. Esc cancels." : "",
          };
          hintEl.textContent = hints[tool] || "";
          if (S.pages.length) await renderOverlay();
        }
        document.querySelectorAll(".sejda-tool-btn").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));
        document.querySelectorAll("[data-subtool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.subtool)));
        $("chooseImageBtn").addEventListener("click", () => { imgInput.value = ""; imgInput.click(); });

        /* signature pad */
        const sigCtx = sigPad.getContext("2d");
        let signing = false;
        sigCtx.lineWidth = 3; sigCtx.lineCap = "round"; sigCtx.strokeStyle = "#0f172a";
        const sigPos = (e) => { const r = sigPad.getBoundingClientRect(); return { x: ((e.clientX - r.left) / r.width) * sigPad.width, y: ((e.clientY - r.top) / r.height) * sigPad.height }; };
        sigPad.addEventListener("pointerdown", (e) => { e.preventDefault(); signing = true; const p = sigPos(e); sigCtx.beginPath(); sigCtx.moveTo(p.x, p.y); });
        sigPad.addEventListener("pointermove", (e) => { if (!signing) return; e.preventDefault(); const p = sigPos(e); sigCtx.lineTo(p.x, p.y); sigCtx.stroke(); });
        window.addEventListener("pointerup", () => { signing = false; });
        $("openSignPadBtn").addEventListener("click", () => sigModal.classList.add("open"));
        $("sigClearBtn").addEventListener("click", () => sigCtx.clearRect(0, 0, sigPad.width, sigPad.height));
        $("sigTypeUseBtn").addEventListener("click", () => {
          const name = $("sigTypeInput").value.trim();
          if (!name) { say("Type your name first, or draw your signature."); return; }
          const c = document.createElement("canvas"); c.width = 600; c.height = 180;
          const x = c.getContext("2d");
          const style = $("sigTypeStyle").value;
          let fs = 84;
          x.font = "italic 600 " + fs + "px " + style;
          while (fs > 24 && x.measureText(name).width > 560) { fs -= 4; x.font = "italic 600 " + fs + "px " + style; }
          x.fillStyle = "#111827"; x.textAlign = "center"; x.textBaseline = "middle";
          x.fillText(name, 300, 92);
          const id = uid("a"); S.assets[id] = { src: c.toDataURL("image/png"), mime: "image/png", w: c.width, h: c.height };
          S.signature = id; sigModal.classList.remove("open"); setTool("sign"); say("Typed signature saved. Tap the page where you want to sign.");
        });
        $("sigCloseBtn").addEventListener("click", () => sigModal.classList.remove("open"));
        $("sigUseBtn").addEventListener("click", () => {
          const id = uid("a"); S.assets[id] = { src: sigPad.toDataURL("image/png"), mime: "image/png", w: sigPad.width, h: sigPad.height };
          S.signature = id; sigModal.classList.remove("open"); setTool("sign"); say("Signature saved. Tap the page where you want to sign.");
        });

        /* --------------------------------------------------------- PAGE TOOLS */
        async function goto(i) { await finishEditing(); S.poly = null; updatePolygonUi(); S.cur = clamp(i, 0, S.pages.length - 1); S.selected = null; await renderPage(); }
        prevBtn.addEventListener("click", () => goto(S.cur - 1));
        nextBtn.addEventListener("click", () => goto(S.cur + 1));

        async function rotateCurrent() {
          if (!S.pages.length) return; await finishEditing(); pushUndo(); curPage().rot = (curPage().rot + 90) % 360; await renderPage();
          say("Page rotated. Tip: rotate pages last — anything you add on a rotated view turns with the page.");
        }
        rotateBtn.addEventListener("click", rotateCurrent); $("railRotate").addEventListener("click", rotateCurrent);

        async function insertBlank() {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const { W, H } = baseDimsOf(curPage());
          S.pages.splice(S.cur + 1, 0, { id: uid("p"), src: null, rot: 0, w: W, h: H, items: [] });
          S.cur += 1; await renderPage(); say("Inserted a blank page.");
        }
        insertBtn.addEventListener("click", insertBlank); $("railInsert").addEventListener("click", insertBlank);

        dupBtn.addEventListener("click", async () => {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const src = curPage();
          const copy = JSON.parse(JSON.stringify(src)); copy.id = uid("p"); copy.items.forEach((i) => (i.id = uid("it")));
          S.pages.splice(S.cur + 1, 0, copy); S.cur += 1; await renderPage();
          say("Page duplicated (text edits on the original text apply to both copies).");
        });

        async function deleteCurrent() {
          if (S.pages.length <= 1) return; await finishEditing(); pushUndo();
          S.pages.splice(S.cur, 1); S.cur = Math.min(S.cur, S.pages.length - 1); await renderPage(); say("Page deleted.");
        }
        delBtn.addEventListener("click", deleteCurrent); $("railDelete").addEventListener("click", deleteCurrent);

        clearEditsBtn.addEventListener("click", async () => {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const pg = curPage(); pg.items = [];
          if (pg.src !== null) {
            Object.keys(S.edits).forEach((k) => { if (S.edits[k].src === pg.src) delete S.edits[k]; });
          }
          updateButtons(); await renderOverlay(); say("Cleared edits on this page.");
        });

        async function applyZoom(z, anchor) {
          if (!S.pages.length) return;
          const next = clamp(Number(z.toFixed(2)), 0.5, 3);
          if (next === S.zoom && !anchor) { say("Zoom: " + Math.round(S.zoom * 100) + "%"); return; }
          let ratio = null;
          if (anchor) {
            const r = sheet.getBoundingClientRect();
            if (r.width > 0) ratio = { x: (anchor.x - r.left) / r.width, y: (anchor.y - r.top) / r.height };
          }
          S.zoom = next; await renderPage();
          if (anchor && ratio) {
            const r = sheet.getBoundingClientRect();
            const dx = anchor.x - (r.left + ratio.x * r.width), dy = anchor.y - (r.top + ratio.y * r.height);
            stage.scrollLeft -= dx; window.scrollBy(-dx, -dy);
          }
          say("Zoom: " + Math.round(S.zoom * 100) + "%");
        }
        fitZoomBtn.addEventListener("click", () => applyZoom(1));
        zoomInBtn.addEventListener("click", () => applyZoom(S.zoom + 0.25));
        zoomOutBtn.addEventListener("click", () => applyZoom(S.zoom - 0.25));
        $("railZoomIn").addEventListener("click", () => applyZoom(S.zoom + 0.2));
        $("railZoomOut").addEventListener("click", () => applyZoom(S.zoom - 0.2));
        /* Ctrl+scroll (and trackpad pinch, which browsers send as
           ctrl+wheel) zooms ONLY the PDF. Without preventDefault the
           whole browser zooms and the editor layout/editing breaks. */
        let wheelZoom = null, wheelTimer = null;
        stage.addEventListener("wheel", (e) => {
          if (!(e.ctrlKey || e.metaKey) || !S.pages.length) return;
          e.preventDefault();
          const base = wheelZoom != null ? wheelZoom : S.zoom;
          const dy = clamp(e.deltaY * (e.deltaMode === 1 ? 33 : 1), -120, 120);
          wheelZoom = clamp(base * Math.exp(-dy * 0.0012), 0.5, 3);
          const anchor = { x: e.clientX, y: e.clientY };
          clearTimeout(wheelTimer);
          wheelTimer = setTimeout(() => { const z = wheelZoom; wheelZoom = null; applyZoom(z, anchor); }, 60);
        }, { passive: false });

        // pinch zoom (commit when fingers lift)
        let pinch = null;
        const dist2 = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
        stage.addEventListener("touchstart", (e) => { if (e.touches.length === 2 && S.pages.length) pinch = { d: dist2(e.touches), z: S.zoom, live: S.zoom }; }, { passive: true });
        stage.addEventListener("touchmove", (e) => {
          if (pinch && e.touches.length === 2) {
            e.preventDefault();
            pinch.live = clamp(pinch.z * (dist2(e.touches) / Math.max(1, pinch.d)), 0.5, 3);
            sheet.style.transformOrigin = "top left"; sheet.style.transform = "scale(" + (pinch.live / pinch.z).toFixed(3) + ")";
          }
        }, { passive: false });
        stage.addEventListener("touchend", async (e) => {
          if (pinch && e.touches.length < 2) { const z = pinch.live; pinch = null; sheet.style.transform = ""; await applyZoom(z); }
        });

        // re-fit when the window changes width
        let rz = null;
        window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (S.pages.length && !S.editor) renderPage(); }, 250); });

        /* --------------------------------------------------- FIND & REPLACE */
        async function ensureAllSegments() {
          for (let src = 0; src < S.pdf.numPages; src++) {
            if (S.browserSegs[src] && S.browserSegs[src].every((seg) => seg.colorSampled && (seg.sampleScale || 0) >= 2.5)) continue;
            const page = await S.pdf.getPage(src + 1);
            const vp1 = page.getViewport({ scale: 1 });
            S.baseDims[src] = { W: vp1.width, H: vp1.height };
            S.pageRot[src] = page.rotate || 0;
            if (!S.browserSegs[src]) S.browserSegs[src] = await extractBrowserSegs(page, src);
            if (S.browserSegs[src].some((seg) => !seg.colorSampled || (seg.sampleScale || 0) < 2.5)) {
              const vp = page.getViewport({ scale: 3, rotation: page.rotate || 0 });
              const c = document.createElement("canvas");
              c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
              await page.render({ canvasContext: c.getContext("2d"), canvas: c, viewport: vp }).promise;
              sampleSegColors(c, S.browserSegs[src], 3);
            }
          }
        }
        function findOccurrences(q) {
          const needle = q.toLowerCase(); const hits = [];
          for (let src = 0; src < S.pdf.numPages; src++) {
            for (const seg of S.browserSegs[src] || []) {
              const effective = S.edits[seg.id] ? S.edits[seg.id].text : seg.text;
              let count = 0, at = effective.toLowerCase().indexOf(needle);
              while (at >= 0) { count++; at = effective.toLowerCase().indexOf(needle, at + Math.max(1, needle.length)); }
              if (count) hits.push({ src, seg, count });
            }
          }
          return hits;
        }
        findRunBtn.addEventListener("click", async () => {
          const q = (findQueryInput.value || "").trim();
          if (!q || !S.pdf) { findResultText.textContent = "Enter a search word."; return; }
          findResultText.textContent = "Searching...";
          await ensureAllSegments();
          const hits = findOccurrences(q);
          const total = hits.reduce((a, h) => a + h.count, 0);
          if (!total) { findResultText.textContent = "No matches found."; return; }
          const pages = [...new Set(hits.map((h) => h.src + 1))];
          findResultText.textContent = total + " match(es) on page(s): " + pages.join(", ");
          const idx = S.pages.findIndex((pg) => pg.src === hits[0].src);
          if (idx >= 0 && idx !== S.cur) await goto(idx);
        });
        replaceAllBtn.addEventListener("click", async () => {
          const q = (findQueryInput.value || "").trim();
          if (!q || !S.pdf) { findResultText.textContent = "Enter text to find first."; return; }
          const replacement = replaceQueryInput.value || "";
          findResultText.textContent = "Replacing...";
          await ensureAllSegments();
          const hits = findOccurrences(q);
          const total = hits.reduce((a, h) => a + h.count, 0);
          if (!total) { findResultText.textContent = "No matches found."; return; }
          pushUndo();
          const esc = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const re = new RegExp(esc, "gi");
          for (const { src, seg } of hits) {
            const prev = S.edits[seg.id];
            const effective = prev ? prev.text : seg.text;
            const text = effective.replace(re, () => replacement);
            const base = segBaseStyle(seg);
            if (text === seg.text) { delete S.edits[seg.id]; continue; }
            S.edits[seg.id] = prev ? Object.assign({}, prev, { text }) : {
              id: seg.id, src, mode: "browser", text,
              family: base.family, bold: base.bold, italic: base.italic, weight: base.weight, matchKey: base.matchKey, origFont: base.origFont,
              size: base.size, color: base.color,
              bg: seg.bg || "#ffffff", fontChanged: false,
              bbox: seg.bbox, origin: seg.origin, orig_text: seg.text, font: seg.font || "",
              dims: Object.assign({}, S.baseDims[src]), pageRotation: S.pageRot[src] || 0, angle: seg.angle || 0, textWidth: seg.textWidth || (seg.bbox[2] - seg.bbox[0]),
              view: seg.bbox.slice(), view_origin: seg.origin.slice(),
            };
          }
          updateButtons(); await renderOverlay();
          findResultText.textContent = "Replaced " + total + " occurrence(s). Tap Apply changes to save.";
          say("Replaced " + total + " occurrence(s).");
        });
        [findQueryInput, replaceQueryInput].forEach((input) => input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); (input === findQueryInput ? findRunBtn : replaceAllBtn).click(); }
        }));

        /* ================================================================
           EXPORT — one pipeline for every kind of edit
           1. PDFium (WASM) permanently removes edited/redacted originals
           2. pdf-lib writes replacements and everything else on the result
           ================================================================ */
        const WORKER_BASE14 = { sans: ["Helvetica", "HelveticaBold", "HelveticaOblique", "HelveticaBoldOblique"], serif: ["TimesRoman", "TimesRomanBold", "TimesRomanItalic", "TimesRomanBoldItalic"], mono: ["Courier", "CourierBold", "CourierOblique", "CourierBoldOblique"] };

        function makeMapper(page, PL) {
          const R = ((page.getRotation().angle % 360) + 360) % 360;
          const b = page.getCropBox(); const cw = b.width, ch = b.height;
          const pt = (dx, dy) => {
            switch (R) {
              case 90: return { x: b.x + dy, y: b.y + dx };
              case 180: return { x: b.x + cw - dx, y: b.y + dy };
              case 270: return { x: b.x + cw - dy, y: b.y + ch - dx };
              default: return { x: b.x + dx, y: b.y + ch - dy };
            }
          };
          return { R, pt, rot: PL.degrees(R) };
        }

        /* PDFium true redaction, lazy-loaded only when exporting edits.
           Pinned + SHA-384 verified before use; MIT package / Apache PDFium. */
        const PDFIUM_JS_URL = "https://cdn.jsdelivr.net/npm/@embedpdf/pdfium@2.15.1/dist/index.browser.js";
        const PDFIUM_WASM_URL = "https://cdn.jsdelivr.net/npm/@embedpdf/pdfium@2.15.1/dist/pdfium.wasm";
        const PDFIUM_JS_SHA384 = "o8Dn8ioVE0jXPi1PMvUswoqzyrKluWxNM1FiVDoPEIDLCQDuZ0P4b8hamukqlzWU";
        const PDFIUM_WASM_SHA384 = "8x2oOCrgLjVekad372jJmb/CWT9Y1ZhQYXylsxDiyC9oSqWdSr3pCyR4wKg4v636";
        let pdfiumPromise = null;
        async function sha384b64(buf) {
          const digest = await crypto.subtle.digest("SHA-384", buf);
          return btoa(String.fromCharCode(...new Uint8Array(digest)));
        }
        function loadPdfium() {
          if (!pdfiumPromise) pdfiumPromise = (async () => {
            const [jsBuf, wasmBuf] = await Promise.all([
              fetch(PDFIUM_JS_URL).then((r) => { if (!r.ok) throw new Error("PDFium download failed"); return r.arrayBuffer(); }),
              fetch(PDFIUM_WASM_URL).then((r) => { if (!r.ok) throw new Error("PDFium WASM download failed"); return r.arrayBuffer(); }),
            ]);
            if (await sha384b64(jsBuf) !== PDFIUM_JS_SHA384 || await sha384b64(wasmBuf) !== PDFIUM_WASM_SHA384) {
              throw new Error("PDFium integrity check failed");
            }
            const blobUrl = URL.createObjectURL(new Blob([jsBuf], { type: "text/javascript" }));
            try {
              const mod = await import(blobUrl);
              const m = await mod.init({ wasmBinary: wasmBuf, locateFile: (path) => path.endsWith(".wasm") ? PDFIUM_WASM_URL : path });
              m.PDFiumExt_Init();
              return m;
            } finally { URL.revokeObjectURL(blobUrl); }
          })();
          return pdfiumPromise;
        }
        /* rects: [{src, bbox:[x0,y0,x1,y1] display pts, dims:{W,H}, pageRotation}] */
        async function redactOriginals(bytes, rects) {
          if (!rects.length) return { bytes, removed: 0 };
          const m = await loadPdfium();
          const data = new Uint8Array(bytes);
          const ptr = m.pdfium.wasmExports.malloc(data.length);
          m.pdfium.HEAPU8.set(data, ptr);
          const doc = m.FPDF_LoadMemDocument(ptr, data.length, "");
          if (!doc) throw new Error("PDFium could not open the PDF");
          let removed = 0;
          try {
            const bySrc = {};
            rects.forEach((r) => { (bySrc[r.src] = bySrc[r.src] || []).push(r); });
            for (const src of Object.keys(bySrc)) {
              /* Apply redactions ONE at a time, regenerating page content
                 and reloading the page between each. Creating every annot
                 upfront and applying them against stale page/object state
                 can corrupt neighbouring glyphs in subset-font documents. */
              for (const r of bySrc[src]) {
                const page = m.FPDF_LoadPage(doc, Number(src));
                if (!page) continue;
                const { W, H } = r.dims || { W: 612, H: 792 };
                const rot = 0; // display dims already include intrinsic page rotation
                const toPage = (dx, dy) => {
                  const xp = m.pdfium.wasmExports.malloc(8), yp = m.pdfium.wasmExports.malloc(8);
                  const ok = m.FPDF_DeviceToPage(page, 0, 0, Math.round(W), Math.round(H), rot, Math.round(dx), Math.round(dy), xp, yp);
                  const out = ok ? [m.pdfium.getValue(xp, "double"), m.pdfium.getValue(yp, "double")] : null;
                  m.pdfium.wasmExports.free(xp); m.pdfium.wasmExports.free(yp);
                  return out;
                };
                const a = toPage(r.bbox[0] - 1, r.bbox[1] - 1), b = toPage(r.bbox[2] + 1, r.bbox[3] + 1);
                if (!a || !b) { m.FPDF_ClosePage(page); continue; }
                const rp = m.pdfium.wasmExports.malloc(16);
                m.pdfium.setValue(rp, Math.min(a[0], b[0]), "float");
                m.pdfium.setValue(rp + 4, Math.max(a[1], b[1]), "float");
                m.pdfium.setValue(rp + 8, Math.max(a[0], b[0]), "float");
                m.pdfium.setValue(rp + 12, Math.min(a[1], b[1]), "float");
                const annot = m.FPDFPage_CreateAnnot(page, 28); // REDACT subtype
                if (annot && m.FPDFAnnot_SetRect(annot, rp)) {
                  if (m.EPDFAnnot_ApplyRedaction(page, annot)) removed++;
                  m.FPDFPage_GenerateContent(page);
                }
                if (annot) m.FPDFPage_CloseAnnot(annot);
                m.pdfium.wasmExports.free(rp);
                m.FPDF_ClosePage(page);
              }
            }
            const writer = m.PDFiumExt_OpenFileWriter();
            if (!m.PDFiumExt_SaveAsCopy(doc, writer)) throw new Error("PDFium could not save the PDF");
            const size = m.PDFiumExt_GetFileWriterSize(writer);
            const outPtr = m.pdfium.wasmExports.malloc(size);
            m.PDFiumExt_GetFileWriterData(writer, outPtr, size);
            const out = m.pdfium.HEAPU8.slice(outPtr, outPtr + size);
            m.pdfium.wasmExports.free(outPtr);
            m.PDFiumExt_CloseFileWriter(writer);
            return { bytes: out.buffer, removed };
          } finally {
            m.FPDF_CloseDocument(doc);
            m.pdfium.wasmExports.free(ptr);
          }
        }

        applyBtn.addEventListener("click", async () => {
          if (!S.pages.length) return;
          await finishEditing();
          applyBtn.disabled = true;
          const warnings = [];
          try {
            await libsReady();
            const PL = getPdfLib();
            const { PDFDocument, StandardFonts, rgb, degrees, PDFString } = PL;
            const textEdits = Object.values(S.edits);
            const redactRects = textEdits.map((e) => ({ src: e.src, bbox: e.bbox, dims: e.dims, pageRotation: e.pageRotation }));
            const seenRedact = new Set();
            for (const pg of S.pages) {
              if (pg.src === null) continue;
              for (const it of pg.items) {
                if (it.type !== "redact") continue;
                const key = pg.src + ":" + it.id;
                if (seenRedact.has(key)) continue; seenRedact.add(key);
                redactRects.push({ src: pg.src, bbox: [it.x, it.y, it.x + it.w, it.y + it.h],
                  dims: Object.assign({}, baseDimsOf(pg)), pageRotation: S.pageRot[pg.src] || 0 });
              }
            }
            let work = S.bytes, trulyRemoved = false;
            if (redactRects.length) {
              try {
                say("Removing original text on your device...");
                const result = await redactOriginals(S.bytes, redactRects);
                work = result.bytes; trulyRemoved = result.removed >= redactRects.length;
                if (!trulyRemoved) warnings.push("Some original text could not be permanently removed and was covered instead");
              } catch (e) {
                warnings.push("True-removal engine unavailable (" + (e.message || e) + "); original text was covered, not removed");
              }
            }
            const doc = await PDFDocument.load(work, { ignoreEncryption: true });
            say("Building your PDF...");

            // ---- fonts (embedded lazily)
            const fontCache = {};
            const getStandardFont = async (family, bold, italic) => {
              const idx = bold && italic ? 3 : bold ? 1 : italic ? 2 : 0;
              const name = (WORKER_BASE14[family] || WORKER_BASE14.sans)[idx];
              if (!fontCache[name]) fontCache[name] = await doc.embedFont(StandardFonts[name]);
              return fontCache[name];
            };
            /* Embed the same matched TTF used in preview. Falls back to
               standard fonts if fontkit/font download fails.
               NOTE: embed the FULL font, never subset:true — fontkit
               subsetting of these TTFs produces a broken subset where
               most glyphs render blank (text extraction still looks
               fine, so this only shows visually). Full embed costs
               ~100-300 KB per distinct matched font. */
            const getFont = async (st) => {
              const style = typeof st === "object" && st !== null ? st : { family: st };
              try {
                const resolved = resolveFontFile(style);
                const cacheKey = "ttf:" + resolved.url;
                if (!fontCache[cacheKey]) {
                  const fk = await loadFontkit();
                  doc.registerFontkit(fk);
                  const buf = await fetchFontBytes(resolved);
                  fontCache[cacheKey] = await doc.embedFont(buf, { subset: false });
                }
                return fontCache[cacheKey];
              } catch (_) {
                return getStandardFont(style.family, (style.weight || (style.bold ? 700 : 400)) >= 600, style.italic);
              }
            };
            const safeText = (font, str) => {
              let out = "", bad = new Set();
              for (const ch of String(str).replace(/\t/g, "    ")) {
                try { font.encodeText(ch); out += ch; } catch (_) { out += "?"; bad.add(ch); }
              }
              if (bad.size) warnings.push("Characters not supported by the matched font were replaced with '?': " + [...bad].join(" ").slice(0, 30));
              return out;
            };

            // ---- page structure (delete / duplicate / insert / reorder)
            const origPages = doc.getPages();
            const usedSrc = new Set(); const finalPages = [];
            for (const pg of S.pages) {
              if (pg.src === null) finalPages.push(doc.addPage([pg.w || 595.28, pg.h || 841.89]));
              else if (!usedSrc.has(pg.src)) { usedSrc.add(pg.src); finalPages.push(origPages[pg.src]); }
              else { const [c] = await doc.copyPages(doc, [pg.src]); finalPages.push(c); }
            }
            for (let i = doc.getPageCount() - 1; i >= 0; i--) doc.removePage(i);
            finalPages.forEach((p) => doc.addPage(p));

            const form = doc.getForm();
            const browserEdits = textEdits;

            for (let i = 0; i < S.pages.length; i++) {
              const pg = S.pages[i]; const page = finalPages[i];
              const m = makeMapper(page, PL);

              // replacement text (original already removed by PDFium when possible)
              if (pg.src !== null) {
                for (const e of browserEdits.filter((x) => x.src === pg.src)) {
                  const [x0, y0, x1, y1] = e.bbox;
                  if (!trulyRemoved) {
                    const bl = m.pt(x0 - 1, y1 + 1);
                    const c = hexToRgb01(e.bg || "#ffffff");
                    page.drawRectangle({ x: bl.x, y: bl.y, width: x1 - x0 + 2, height: y1 - y0 + 2, rotate: m.rot, color: rgb(c.r, c.g, c.b), borderWidth: 0 });
                  }
                  if (e.text.trim()) {
                    const font = await getFont(e);
                    const text = safeText(font, e.text);
                    const targetW = Math.max(4, e.textWidth || (x1 - x0));
                    // Exact original size and thickness: no stretching,
                    // no shrink-to-fit. Overflow is allowed.
                    const size = e.size;
                    const measured = font.widthOfTextAtSize(text, size);
                    let ox = e.origin[0];
                    const pageW = (e.dims && e.dims.W) || 612;
                    const leftMargin = x0, rightMargin = pageW - x1;
                    if (measured < targetW && leftMargin > 40 && Math.abs(leftMargin - rightMargin) < pageW * 0.08) ox += (targetW - measured) / 2;
                    else if (measured < targetW && rightMargin < 40 && leftMargin > 80) ox = x1 - measured;
                    const o = m.pt(ox, e.origin[1]); const tc = hexToRgb01(e.color);
                    page.drawText(text, { x: o.x, y: o.y, size, font, color: rgb(tc.r, tc.g, tc.b), rotate: degrees(m.R - (e.angle || 0)) });
                  }
                }
              }

              // items added by the user
              for (const it of pg.items) {
                if (it.type === "markup") {
                  const c = hexToRgb01(it.color); const col = rgb(c.r, c.g, c.b);
                  if (it.kind === "highlight") {
                    const bl = m.pt(it.x, it.y + it.h);
                    page.drawRectangle({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, color: col, opacity: 0.4, borderWidth: 0 });
                  } else {
                    const yy = it.kind === "underline" ? it.y + it.h - 1 : it.y + it.h / 2;
                    page.drawLine({ start: m.pt(it.x, yy), end: m.pt(it.x + it.w, yy), thickness: 1.6, color: col });
                  }
                } else if (it.type === "redact") {
                  const bl = m.pt(it.x, it.y + it.h);
                  page.drawRectangle({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, color: rgb(0.07, 0.09, 0.15), borderWidth: 0 });
                } else if (it.type === "whiteout") {
                  const c = hexToRgb01(it.color); const bl = m.pt(it.x, it.y + it.h);
                  page.drawRectangle({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, color: rgb(c.r, c.g, c.b), borderWidth: 0 });
                } else if (it.type === "text") {
                  const font = await getFont(it); const c = hexToRgb01(it.color);
                  const lines = String(it.text).split("\n"); const off = (BASELINE[it.family] || 0.94) * it.size;
                  lines.forEach((ln, k) => {
                    if (!ln) return;
                    const o = m.pt(it.x, it.y + off + k * it.size * 1.2);
                    page.drawText(safeText(font, ln), { x: o.x, y: o.y, size: it.size, font, color: rgb(c.r, c.g, c.b), rotate: m.rot });
                  });
                } else if (it.type === "shape") {
                  const bc = hexToRgb01(it.color); const border = rgb(bc.r, bc.g, bc.b);
                  const bw = it.borderWidth != null ? it.borderWidth : 2.5;
                  const fc = hexToRgb01(it.fillColor || "#facc15");
                  const fillOpts = it.fill === false ? {} : { color: rgb(fc.r, fc.g, fc.b), opacity: it.opacity != null ? it.opacity : 0.45 };
                  if (it.shape === "line") {
                    const a = m.pt(it.x, it.y + (it.dir === "up" ? it.h : 0)), b = m.pt(it.x + it.w, it.y + (it.dir === "up" ? 0 : it.h));
                    page.drawLine({ start: a, end: b, thickness: Math.max(bw, 0.5), color: border,
                      opacity: it.fill === false ? 1 : Math.max(it.opacity != null ? it.opacity : 0.45, 0.15) });
                  } else if (it.shape === "circle") {
                    const ctr = m.pt(it.x + it.w / 2, it.y + it.h / 2);
                    page.drawEllipse(Object.assign({ x: ctr.x, y: ctr.y, xScale: it.w / 2, yScale: it.h / 2, rotate: m.rot,
                      borderColor: border, borderWidth: bw, borderOpacity: 1 }, fillOpts));
                  } else if (it.shape === "polygon" && it.pts && it.pts.length > 2) {
                    /* drawSvgPath: origin is the display top-left in PDF
                       coords, path y grows downward (verified visually). */
                    const origin = m.pt(it.x, it.y);
                    const path = it.pts.map((q, k) => (k ? "L " : "M ") + (q[0] * it.w).toFixed(2) + " " + (q[1] * it.h).toFixed(2)).join(" ") + " Z";
                    page.drawSvgPath(path, Object.assign({ x: origin.x, y: origin.y, rotate: m.rot,
                      borderColor: border, borderWidth: bw, borderOpacity: 1 }, fillOpts));
                  } else {
                    const bl = m.pt(it.x, it.y + it.h);
                    page.drawRectangle(Object.assign({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot,
                      borderColor: border, borderWidth: bw, borderOpacity: 1 }, fillOpts));
                  }
                } else if (it.type === "stroke") {
                  const c = hexToRgb01(it.color); const col = rgb(c.r, c.g, c.b);
                  for (let k = 1; k < it.pts.length; k++) {
                    page.drawLine({ start: m.pt(it.x + it.pts[k - 1][0], it.y + it.pts[k - 1][1]), end: m.pt(it.x + it.pts[k][0], it.y + it.pts[k][1]), thickness: it.width, color: col, lineCap: 1 });
                  }
                } else if (it.type === "image" || it.type === "sign") {
                  const a = S.assets[it.asset]; if (!a) continue;
                  const bytes = Uint8Array.from(atob(a.src.split(",")[1]), (ch) => ch.charCodeAt(0));
                  const img = a.mime === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
                  const bl = m.pt(it.x, it.y + it.h);
                  page.drawImage(img, { x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot });
                } else if (it.type === "link") {
                  const a = m.pt(it.x, it.y), b = m.pt(it.x + it.w, it.y + it.h);
                  const ctx = doc.context;
                  const ref = ctx.register(ctx.obj({
                    Type: "Annot", Subtype: "Link", Rect: [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)],
                    Border: [0, 0, 0], A: { Type: "Action", S: "URI", URI: PDFString.of(it.url) },
                  }));
                  page.node.addAnnot(ref);
                } else if (it.type === "form") {
                  const bl = m.pt(it.x, it.y + it.h);
                  let name = "field_" + String(it.id).replace(/[^A-Za-z0-9_]/g, "_");
                  const taken = new Set(form.getFields().map((f) => f.getName()));
                  if (taken.has(name)) { let k = 2; while (taken.has(name + "_" + k)) k++; name = name + "_" + k; }
                  const opts = { x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, borderColor: rgb(0.3, 0.35, 0.45), borderWidth: 1, backgroundColor: rgb(1, 1, 1) };
                  if (it.formType === "checkbox") form.createCheckBox(name).addToPage(page, opts);
                  else { const tf = form.createTextField(name); tf.addToPage(page, opts); tf.setFontSize(11); if (it.value) tf.setText(it.value); }
                }
              }

              if (pg.rot) page.setRotation(degrees((page.getRotation().angle + pg.rot) % 360));
            }

            const saved = await doc.save();
            const outName = "edited-" + S.name.replace(/^edited-/, "");
            downloadPdfBytes(saved, outName);
            const uniq = [...new Set(warnings)];
            say("Done! Downloaded " + outName + "." + (uniq.length ? " Notes: " + uniq.slice(0, 3).join(" · ") : ""));
          } catch (err) {
            say("Error applying changes: " + (err.message || err));
          } finally {
            applyBtn.disabled = !S.pages.length;
          }
        });

        /* ----------------------------------------------------------- startup */
        try { localStorage.removeItem("free_pdf_studio_render_url"); } catch (_) {} // legacy backend URL: ignore, nothing uploads
        if (window.pdfjsLib) {
          pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsLib.GlobalWorkerOptions.workerSrc || "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
        }
        window.__pdfEditor = S; // handy for debugging in the browser console
      })();
