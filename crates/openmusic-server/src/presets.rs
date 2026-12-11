use openmusic_core::{CotMode, Preset};

pub(crate) fn all() -> Vec<Preset> {
    [
        Preset {
            id: "warm-piano-pop".into(),
            name: "Warm Piano Pop".into(),
            description: "An unhurried piano ballad with light drums".into(),
            style: "Warm piano pop, close-miked acoustic grand, expressive female lead, brushed drums, 88 BPM".into(),
            lyrics: "[Verse]\nLeave the kitchen light on low\nI can find my way back home\n[Chorus]\nWhen the windows catch the blue\nEvery room remembers you".into(),
            cot: CotMode::Full,
            bpm: 88,
            tags: ["Pop", "Piano", "Warm", "88 BPM"].map(String::from).into(),
        },
        Preset {
            id: "tonight-awake-nu-disco".into(),
            name: "Tonight Awake Nu-Disco".into(),
            description: "A late-night dance track with octave bass and tight rhythm guitar".into(),
            style: "Nu-disco, syncopated octave bass, clipped clean guitar, four-on-the-floor kick, glossy synth strings and layered vocals, 116 BPM".into(),
            lyrics: "[Verse]\nTrain lights slide across the glass\nWe watch the empty stations pass\n[Chorus]\nWe're still awake tonight\nTake the long way through the lights".into(),
            cot: CotMode::Full,
            bpm: 116,
            tags: ["Disco", "Dance", "Bass", "116 BPM"].map(String::from).into(),
        },
        Preset {
            id: "cyber-metal".into(),
            name: "Cyber Metal".into(),
            description: "Palm-muted riffs with industrial percussion".into(),
            style: "Cyber metal, palm-muted guitars, double-kick drums, industrial percussion, dark synth octave leads, 152 BPM".into(),
            lyrics: "[Verse]\nI hear the relay miss a beat\nA static pulse beneath the street\n[Chorus]\nCut the line and count to three\nThe signal never carried me".into(),
            cot: CotMode::Full,
            bpm: 152,
            tags: ["Metal", "Industrial", "Guitar", "152 BPM"].map(String::from).into(),
        },
        Preset {
            id: "midnight-jazz-funk-cover".into(),
            name: "Midnight Jazz-Funk Cover".into(),
            description: "A melody-led cover arrangement with seventh chords and a pocket groove".into(),
            style: "Midnight jazz-funk, electric piano voicings, tenor saxophone, syncopated bass, brushed drums, 104 BPM".into(),
            lyrics: "[Verse]\nA taxi turns on empty Main\nThe awnings catch the last of the rain\n[Chorus]\nStay until the streetlights fade\nAnd hum the tune the drummer played".into(),
            cot: CotMode::Melody,
            bpm: 104,
            tags: ["Jazz", "Funk", "Cover", "104 BPM"].map(String::from).into(),
        },
        Preset {
            id: "rainy-lo-fi-study".into(),
            name: "Rainy Lo-Fi Study".into(),
            description: "A quiet loop built from felt piano and a soft drum break".into(),
            style: "Rainy lo-fi study music, felt piano, brushed drum break, tape flutter, mellow descending bass, 76 BPM".into(),
            lyrics: "[Instrumental]\nFelt piano motif over a slow drum break, with space between phrases".into(),
            cot: CotMode::Off,
            bpm: 76,
            tags: ["Lo-fi", "Study", "Instrumental", "76 BPM"].map(String::from).into(),
        },
    ].into()
}
