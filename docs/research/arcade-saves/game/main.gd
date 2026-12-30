extends Node2D
# A counter in user://. It knows nothing about the launch page: the prints are
# only for the tests, which read them from the page's console.
#   Space: count and save    U: write a file outside the declared save paths

const Version = preload("res://version.gd")
const SAVE := "user://saves/counter.json"
const FORMAT := 1

var count := 0
var last_by := "-"
var readable := true


func say(event: String, extra := {}) -> void:
	var line := {"event": event, "build": Version.BUILD, "count": count, "by": last_by}
	line.merge(extra)
	print("PROBE ", JSON.stringify(line))


func _ready() -> void:
	load_save()
	show_state()


func load_save() -> void:
	if not FileAccess.file_exists(SAVE):
		say("no-save")
		return
	var parser := JSON.new()
	var ok := parser.parse(FileAccess.get_file_as_string(SAVE)) == OK
	var data = parser.data if ok else null
	if typeof(data) != TYPE_DICTIONARY or int(data.get("format", 0)) != FORMAT:
		readable = false
		say("unreadable")
		return
	count = int(data["count"])
	last_by = str(data["by"])
	say("loaded")


func _unhandled_key_input(event: InputEvent) -> void:
	if not event.pressed or event.echo:
		return
	if event.keycode == KEY_SPACE:
		if not readable:
			say("refused-to-overwrite")
			return
		count += Version.STEP
		last_by = Version.BUILD
		DirAccess.make_dir_recursive_absolute("user://saves")
		var file := FileAccess.open(SAVE, FileAccess.WRITE)
		file.store_string(JSON.stringify({"format": FORMAT, "count": count, "by": last_by}))
		file.close()
		say("saved")
	elif event.keycode == KEY_U:
		var other := FileAccess.open("user://device-settings.cfg", FileAccess.WRITE)
		other.store_string("volume=3")
		other.close()
		say("wrote-undeclared")
	show_state()


func show_state() -> void:
	$Label.text = "Build %s\ncount %d (last saved by %s)%s" % [
		Version.BUILD, count, last_by, "" if readable else "\ncannot read this save"]
