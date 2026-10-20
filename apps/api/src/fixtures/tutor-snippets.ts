// Dart/Flutter snippets with one known (seeded) bug each, plus a regex that a correct review must match.
export const SNIPPETS: Array<{ name: string; code: string; bug: RegExp; lang: string }> = [
  { name: "nullable access", lang: "dart", bug: /null|\?\.|!\s|nullable|non-null/i, code:
`class Reminder {
  String? note;
}

int noteLength(Reminder r) {
  return r.note.length;
}` },
  { name: "missing await", lang: "dart", bug: /await|Future/i, code:
`Future<List<String>> fetchPlaces() async {
  await Future.delayed(const Duration(milliseconds: 100));
  return ['home', 'store'];
}

void showPlaces() async {
  final places = fetchPlaces();
  print(places.length);
}` },
  { name: "off-by-one", lang: "dart", bug: /<=|off[- ]by[- ]one|RangeError|out of (range|bounds)|index/i, code:
`void printAll(List<String> items) {
  for (var i = 0; i <= items.length; i++) {
    print(items[i]);
  }
}` },
  { name: "controller not disposed", lang: "dart", bug: /dispose/i, code:
`class NoteField extends StatefulWidget {
  const NoteField({super.key});
  @override
  State<NoteField> createState() => _NoteFieldState();
}

class _NoteFieldState extends State<NoteField> {
  final controller = TextEditingController();

  @override
  Widget build(BuildContext context) {
    return TextField(controller: controller);
  }
}` },
  { name: "setState after await without mounted", lang: "dart", bug: /mounted/i, code:
`class _PlacesState extends State<Places> {
  List<String> places = [];

  Future<void> load() async {
    final result = await api.fetchPlaces();
    setState(() {
      places = result;
    });
  }

  @override
  Widget build(BuildContext context) => Text('\${places.length}');
}` }
];
